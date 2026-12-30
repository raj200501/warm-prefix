# Design

This document records what warm-prefix models, the exact rules it applies, and the decisions
taken along the way with their trade-offs. Where a choice was open, the conservative option was
taken and is marked as a decision (D1, D2, ...).

## 1. Layers

```text
trace (JSONL)  ->  prefix tree  ->  cache state machine  ->  ledger
                                         |                     |
                                         |                     +-- replay / reprice / reconcile
                                         +-- hindsight DP, online policies, keep-alive
profile (JSON)  ------------------------^
```

- `src/trace.ts` parses and validates traces (`docs/TRACE.md`).
- `src/prefix.ts` turns the prompts of a session into a tree of prefixes.
- `src/cache.ts` is the cache state machine: one function that applies a request to one model's
  cache entries, and one that reduces a state to the part that can still matter.
- `src/ledger.ts` prices turns in integer money and produces the ledger.
- `src/profile.ts` validates provider profiles, which are pure data.

Everything is a pure function of plain data except `loadProfile`/`listProfiles`, which read the
JSON files in `profiles/`.

## 2. Money

Prices are integers in micro-dollars per million tokens. A line item of `n` tokens at price `p`
costs `n * p` picodollars (1e-12 USD), which is an integer, so nothing is ever divided or
rounded until a value is printed. Sums are checked against `Number.MAX_SAFE_INTEGER`
(about $9,007 for one total) and throw a `RangeError` beyond it.

- D1. Integers in a `number`, not `bigint`. The scheduler compares and adds millions of costs;
  `bigint` would cost a large constant factor for a range no single session needs. The price is
  a hard ceiling of about $9,007 per total, enforced rather than silently exceeded.
- D2. Fractional knobs are applied to token counts, never to money. A tokenizer ratio or output
  multiplier scales each segment's token count and rounds it to a whole token; the only
  multiplication of money by a fraction is the retry surcharge, done in exact thousandths.

## 3. Prefix tree

Each turn's prompt is a sequence of segments. The prompts of a session form a tree: node = one
segment occurrence, path from the root = a prompt prefix. Nodes are interned by
(parent, kind, hash), so two prompts share a node exactly when they share that prefix. With
this:

- a cache entry is a node id;
- "entry is a prefix of this prompt" is an ancestor test (Euler-tour interval, O(1));
- "longest common prefix" is a lowest common ancestor;
- the tokens of a prefix under a tokenizer ratio are a cumulative array over nodes.

The tree also records, per node, the turn intervals during which the node is on the prompt.
A prompt may be truncated at any depth and earlier content may come back later; a node can
therefore have several intervals.

## 4. Cache rules

The state of the cache is, per model, a set of entries `(prefix, expiry, lifetime)`. Caches of
different models are independent. A request at time `now` on model `m` with prompt `P` does the
following. The parameters in `code font` come from the profile's `cache` object.

**R1. Expiry.** An entry is alive while `now < expiry`. At `now == expiry` it is gone.

**R2. Minimum length.** A prefix shorter than `minCacheableTokens` (a model may override it) is
never cached and never read.

**R3. Explicit mode: breakpoints.** The request places breakpoints at the end of the leading
run of `system`/`tools` segments (the _stable_ boundary) and at the end of the prompt (the
_tail_). Under `anchored` placement it also places one on the deepest live entry that is a
prefix of `P`, which needs `maxBreakpoints >= 2`; the stable breakpoint needs one more.

**R4. Explicit mode: lookup.** The hit is the deepest live entry of `m` that is a prefix of `P`
and can be found. Under `anchored` placement every such entry can be found. Under `tail`
placement an entry is found only if it lies fewer than `lookbackBlocks` segments before the
tail, or sits on the stable breakpoint.

**R5. Explicit mode: billing.** With hit length `R` and prompt length `T`: `R` tokens are billed
at the cache-read price and `T - R` at the cache-write price of the turn's lifetime class.
Nothing is billed at the plain input price, because the tail breakpoint covers the whole
prompt. If `T` is below the minimum length, all `T` tokens are plain input.

**R6. Explicit mode: entries afterwards.** If `refreshOnRead`, every live entry of `m` that is a
prefix of `P` and no longer than `R` gets `expiry = max(expiry, stamp + its own lifetime)`. The
tail and the stable boundary then hold an entry: one that was not alive is created with
`expiry = stamp + lifetime of the turn`. Without `refreshOnRead`, entries at or below the hit
keep their expiry and only breakpoints beyond the hit get new entries. `stamp` is the request's
start or end time according to `ttlAnchor`.

**R7. Automatic mode.** Every request caches its whole prompt. The hit is the longest common
prefix of `P` with any live cached prompt of `m`, of length `R`. If `R` is at least the minimum
length, `min + floor((R - min) / readGranularityTokens) * readGranularityTokens` tokens are
billed at the cache-read price; the rest of the prompt is plain input. There is no write
charge. Afterwards the whole prompt is an entry with `expiry = stamp + lifetime` (when
`refreshOnRead`, or when the prompt extends past `R`), and it replaces entries that are prefixes
of it.

**R8. Keep-alive.** A keep-alive is a request whose prompt is exactly the deepest live prefix of
the last prompt. It bills that prefix at the read price plus `keepAliveOutputTokens` output
tokens, and by R6/R7 restarts the lifetime of what it read. If nothing is alive it is not sent
and costs nothing.

### Decisions in the cache rules

- D3. A read refreshes every entry contained in the prefix read (R6), not only the one entry
  that matched. For providers that hash whole prefixes at breakpoints, this is exact whenever
  the harness re-marks those positions, which the placement in R3 does for the stable boundary
  and the anchor. It can overstate liveness for a third, shallower entry that the request did
  not mark. The alternative (refresh the matched entry only) makes "a warmer cache is never
  worse" false in corner cases: reading a deep entry would let a shallow one die that a colder
  cache would have just rewritten. That monotonicity is what makes the scheduler's pruning
  sound, so the prefix-closed rule was chosen and the corner case is stated as a limitation.
- D4. A refresh never changes an entry's lifetime class. Re-reading a 5-minute entry while
  asking for 1-hour writes extends it by 5 minutes. A free upgrade would under-price the long
  class.
- D5. Under `anchored` placement the lookback window is irrelevant, because the harness knows
  where it cached and marks that position. `tail` placement models a harness that only marks
  the tail, where an entry more than `lookbackBlocks` blocks back is missed even though it is
  alive. Counterfactual pricing defaults to `anchored`: a harness that switches models can be
  expected to place its breakpoints for the model it switches to.
- D6. The role of a block (`kind`) is part of its identity. Two blocks with the same hash but
  different kinds do not match.
- D7. Lifetimes are counted from the request start by default (`ttlAnchor: "start"`). Providers
  do not document the anchor precisely; start is the conservative choice (entries die earlier).
- D8. Requests are applied in order of start time and each sees the entries of all earlier
  requests. Overlapping requests are not modelled.

## 5. Validation

`test/reference.ts` implements R1-R7 a second time, directly on arrays of segment hashes, with
no tree and no pruning. A property test replays random sessions (truncations at arbitrary
depths, recurring content, empty segments, gaps one millisecond either side of a lifetime)
under random profiles through both implementations and requires identical tokens and costs on
every turn. `test/reconcile.test.ts` holds fixtures whose expected usage was derived by hand
from the rules, with the derivation written out.
