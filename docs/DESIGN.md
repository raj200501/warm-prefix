# Design

This document records what warm-prefix models, the exact rules it applies, and the decisions
taken along the way with their trade-offs. Where a choice was open, the conservative option was
taken and is marked as a decision (D1, D2, ...).

## 1. Layers

```text
trace (JSONL)  ->  prefix tree  ->  cache state machine  ->  ledger
                                         |                     |
                                         |                     +-- replay, reprice,
                                         |                         reconcile
                                         +-- hindsight DP, online policies, keep-alive
profile (JSON)  ------------------------^
```

- `src/trace.ts` parses and validates traces (`docs/TRACE.md`).
- `src/prefix.ts` turns the prompts of a session into a tree of prefixes.
- `src/cache.ts` is the cache state machine: one function that applies a request to one model's
  cache entries, and one that reduces a state to the part that can still matter.
- `src/ledger.ts` prices turns in integer money and produces the ledger.
- `src/profile.ts` validates provider profiles, which are pure data.
- `src/optimal.ts` is the hindsight scheduler (section 6); `src/policy.ts` holds the online
  policies and `regret` (section 8); `src/estimator.ts` fits run lengths on a corpus.
- `src/breakeven.ts` and `src/keepalive.ts` are the closed forms (`docs/THEORY.md`).
- `src/compaction.ts` re-places compactions; `src/synth.ts` generates synthetic sessions;
  `src/bench.ts` runs the experiments; `src/report.ts` renders the HTML report.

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

**R3. Explicit mode: breakpoints.** The request always places a breakpoint at the end of the
prompt (the _tail_). Under `anchored` placement it also places one on the deepest live entry
that is a prefix of `P`, which needs `maxBreakpoints >= 2`. With a breakpoint to spare
(`maxBreakpoints >= 2` under `tail` placement, `>= 3` under `anchored`) it places one at the
end of the leading run of `system`/`tools` segments (the _stable_ boundary).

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

### Entries the replay tracks

Under R6 a session that only ever appends keeps every breakpoint it has placed alive: each
request reads the previous prompt and so restarts the lifetime of all of them. Tracking one
entry per turn makes a request cost time proportional to the number of turns before it, and
replay quadratic in the length of the session.

- D29. After each request the simulator folds into the entry at the prompt's tail every entry
  of that model which can no longer be told apart from it: an entry that is a prefix of the
  tail with fewer tokens, has the same expiry and the same lifetime class, is on exactly the
  same prompts from this turn on, and is not on the stable boundary (under `tail` placement it
  must also hold more tokens than the stable boundary, because a read of the boundary alone
  refreshes what is no larger than it). From then on such an entry is read whenever the tail
  entry is read and refreshed by the same requests to the same expiry, so it can never again
  decide a hit, an expiry or the target of a keep-alive. It is not tracked any more, only
  counted, so that `liveEntries` in the cache summary stays what it was. Nothing is folded in
  a turn where another entry on the prompt holds as many tokens as the tail entry (the turn
  appended an empty block), because a keep-alive could then re-read either of the two.
  The rule is narrower than the scheduler's shadowing (section 6): it asks for an equal expiry
  where shadowing accepts a later one, and it never folds the stable boundary. That is what
  keeps it exact with several lifetime classes in one run and with keep-alive requests, where
  shadowing is not. `test/folding.test.ts` replays random sessions with random keep-alives
  through the simulator with and without folding and requires identical ledgers, quotes and
  warm-prefix answers at every step, and it pins each condition with a hand-built session:
  removing any one condition, or either of the two places where the count of an expired
  entry is dropped, makes the file fail. Section 7 of `docs/THEORY.md` is the argument in
  full, and `bench/results/E8.md` has the timings.

## 5. Validation

`test/reference.ts` implements R1-R7 a second time, directly on arrays of segment hashes, with
no tree and no pruning. A property test replays random sessions (truncations at arbitrary
depths, recurring content, empty segments, gaps one millisecond either side of a lifetime)
under random profiles through both implementations and requires identical tokens and costs on
every turn. `test/reconcile.test.ts` holds fixtures whose expected usage was derived by hand
from the rules, with the derivation written out.

## 6. Hindsight optimum

`optimalSchedule` finds the cheapest assignment of models to turns for a whole session, by
dynamic programming over turns. It is exact: a property test compares it with a brute-force
search over all `models^turns` assignments on thousands of random sessions of up to 12 turns
and 3 models (`test/optimal.test.ts`), and every schedule it returns is re-priced by `reprice`
and must match to the picodollar.

**State.** What a schedule has done so far matters to later turns only through the cache: for
every model, the entries it holds and when each expires. The state after turn `t` is that
tuple of entry lists. The transition for running turn `t + 1` on model `m` is `cacheStep` on
`m`'s list; the other lists are unchanged.

**Canonical states.** Different histories often leave caches that no later turn can tell
apart. `canonicalize` removes from each list, without changing the price of any later turn:

1. entries that expire before the next turn starts;
2. entries that no later prompt contains (the tree knows each node's future uses);
3. entries _shadowed_ by a deeper entry of the same model that lives at least as long and is
   on the same future prompts: whenever the shallow one could be read, the deep one is read
   instead.

States with equal canonical lists are merged, keeping the cheaper. Rule 3 is exact only when
every write of the run uses one lifetime class (a refresh restores an entry's own class, D4,
so with mixed classes a shallow long-lived entry can matter after the deep one is gone); the
scheduler applies it only then, and always in automatic mode, where a prompt replaces its
prefixes anyway.

**Dominance.** A state can be dropped if another state costs no more and its cache is at
least as warm for every model: `covers` checks that every entry of the dropped state has a
counterpart that is at least as deep on the same future prompts and expires no earlier. This
is sound because a warmer cache never makes a later turn dearer and never leaves a colder
cache behind, which holds when reads refresh entries (R6 with `refreshOnRead`, D3).

- D9. Dominance is switched off when the profile does not refresh on read, and with mixed
  lifetime classes in explicit mode. In both cases a "warmer" state can lose: without
  refresh, a state that reads an old entry keeps its early expiry where a colder state would
  have written a fresh one. Mutation testing showed the brute-force property does not catch
  an unsound rule there, so the conservative choice is to not prune and let the state space
  grow. A hand-built case (`keeps a costlier state whose cache expires later`) pins the
  expiry comparison.
- D10. A state is compared only with the 256 cheapest survivors of its turn. Dropping fewer
  states is always safe, and it keeps the pass linear when a turn has tens of thousands of
  states.

**Complexity.** In the common case (no content that recurs after a truncation) a model's
canonical list is determined by the last turn it ran, as long as that entry is still alive.
With `L` the number of turns that fit into one lifetime and `M` models, a turn has at most
about `(L + 1)^(M - 1)` states, each with `M` transitions that cost one cache step. Time is
`O(n * L^(M-1) * M)` cache steps, memory `O(n * L^(M-1))` for the back-pointers (five bytes
per state and turn). On the synthetic missions of `bench/results/E6.md` the widest turn has 14
states with two models, 198 with three, 8,477 with four and 62,624 with five.

- D11. For many models the exact search becomes slow, so `constraints.maxStates` offers a
  bounded-width search that keeps the cheapest states of each turn. It returns a feasible
  schedule with its exact cost and sets `stats.exact = false` when it cut anything; such a
  result is an upper bound on the optimum, never presented as the optimum. The default is
  unbounded and exact.
- D12. The scheduler chooses models only. Keep-alive pings are priced by `reprice` but not
  searched over, and the lifetime class is an input (`constraints.lifetime` or the trace's
  per-turn value), not a decision. Searching over both would multiply the state space; the
  keep-alive question is answered separately in closed form.

## 7. Counterfactual pricing

`reprice(session, assignment, profile, assumptions)` prices the same turns under another
model assignment. What "the same turns" means is an assumption, and every ledger lists the
ones it used:

- **Token counts are held at their recorded values.** A different model is assumed to produce
  the same transcript. Two knobs relax this per model: `tokenizerRatio` scales every prompt
  segment (rounded per segment to a whole token) and `outputMultiplier` scales output tokens.
- **Minimum tier.** A turn with `minTier` may only run on a model of that tier or above
  (`tierPolicy: "hard"`, the default; an assignment that violates it throws). With
  `tierPolicy: "penalty"` it may run below its tier and pays `retryPenaltyPermille`
  thousandths of its cost on top, the expected cost of retrying. Where `minTier` comes from
  is up to whoever writes the trace; the synthetic generator draws it per phase.
- **Lifetime class** of cache writes: per turn from the trace, or one class for the run.
- **Breakpoint placement**: `anchored` or `tail` (D5).
- **Keep-alive pings** at given times, priced by R8.
- **Compaction.** `recompact(session, rule)` removes the recorded compactions and places new
  ones wherever the prompt would exceed `thresholdTokens`: a summarisation request (the prompt
  so far plus an instruction, `summaryTokens` of output) followed by a turn whose prompt is
  the stable lead, a summary segment and that turn's new content. `thresholdTokens: 0` never
  compacts. To undo a compaction the trace must mark it (`compaction` on the rewritten turn,
  `summarizer` on the request that wrote the summary); an unmarked truncation is refused.
- D13. `recompact` keeps the recorded content and timing of every other turn. It does not
  model that a model working from a summary might take more turns; like token counts, the
  number of turns is held fixed.

## 8. Online policies

A policy sees a `Decision`: the turn index and time, its minimum tier, whether the prompt was
rewritten, the previous model, running means of growth, output and turn interval, and per
model the prices, the prompt size in that model's tokens, how much of it that model would
read from its cache now and when that entry expires. It sees nothing about the turn's own
output or anything later.
`runPolicy` builds each decision from the simulator state and prices the choices with the same
ledger code as `replay`; `regret` divides by the hindsight optimum under the same assumptions.

- `always-frontier`: the highest tier on every turn.
- `cache-blind`: the cheapest feasible model by list price, ignoring the cache.
- `compaction-only`: keeps its model, changes only where the prompt was rewritten (the cache
  is lost there anyway) or where the turn needs a higher tier.
- `break-even`: for each feasible model, the expected cost of the next `horizon` turns from
  its current cache state (section 1 of `docs/THEORY.md`); moves when the saving exceeds
  `hysteresis` times the cost of the candidate's cold start.
- `break-even-survival`: the same rule with the horizon estimated per decision as the mean
  residual length of the current stretch, from an empirical survival curve of how long
  stretches of each minimum tier last in a corpus (`fitSurvival`).
- `break-even-bayes`: the same rule with a horizon that needs no corpus. A Beta prior on the
  chance that a stretch ends after a turn is updated with the stretches the session has shown
  so far (`posteriorRemaining`, section 6 of `docs/THEORY.md`). Each decision carries the
  lengths of the earlier stretches of every model for this (`pastRuns`).
- `breakEvenClairvoyantPolicy` is not an online policy and not in the command line: it gives
  the rule the true number of turns each stretch has left. It separates the regret of the
  estimate from the regret of the rule (`bench/results/E7.md`).

- D26. Whether the cache of the model being left survives a detour is judged against the
  real expiry of its entry: the detour is expected to end `horizon` mean intervals from now,
  and the entry survives if that is before `warmUntilMs`. An earlier version compared
  `horizon` intervals with a full lifetime, as if the entry had been refreshed at the moment
  of the decision; it was last refreshed one request earlier. With requests 200 s apart and a
  300 s lifetime that version took one-turn detours whose way back cost a full rewrite. The
  test that pins this is in `test/policy.test.ts`. On the synthetic corpus the correction
  moves the totals of E2 by less than one point, in both directions: there the detours it
  now refuses were often long enough to pay anyway.

- D27. The Bayesian estimator assumes geometric stretch lengths because that is the model
  with a conjugate prior and a one-line estimate. It fits whole-session lengths badly (second
  table of E7) and was left as it is: E7 shows that the horizon is not what limits the rule.
  With the true length of every stretch the rule is still above cache-blind on the 5x ladder.
  What is left is the rest of the rule, which prices the stay as if the current model's cache
  were read on every turn of the horizon, whatever the gaps between them, and charges the way
  back as a full rewrite unless the entry is expected to outlive the detour. That reading was
  not tested further.

- D14. The policies are deliberately simple and their regret is reported as measured. On the
  synthetic corpus `cache-blind` is close to the optimum when the price step between tiers is
  5x and the break-even rules do not beat it there; they help when the step is 2x
  (`bench/results/E2.md`). No tuning was done to change that picture.

## 9. Break-even forms and keep-alive

The closed forms and their derivations are in `docs/THEORY.md`. Decisions:

- D15. The break-even answer is an integer number of turns, settled by evaluating the cost
  polynomial at the integers around the real root, so that floating-point error in the root
  cannot shift it. The numeric fallback (`numeric: true`) searches turn by turn. A break-even
  at or beyond 2^53 turns is reported as never: consecutive integers are no longer distinct
  numbers there, and stepping through them would not end. This is not only a matter of
  extreme input: when two models read at the same price per recorded token, the quadratic
  term of their cost difference is a rounding residue and its root lies that far out
  (`test/fixtures/policy-equal-read-price.json`, found by the policy property test). The
  numeric fallback has its own limit (one million turns by default) and reports never past
  it.
- D16. Keep-alive pings follow a fixed timetable, one every `ttl - margin` (5 s margin by
  default, at most a tenth of the lifetime, at least 1 ms because an entry is dead at its
  expiry instant, R1). The margin makes the guarantees additive: a request that arrives inside
  it has paid for one ping the hindsight plan would not have sent.
- D17. The deterministic rule evaluates the limits `ceil(B/r) - 1` and one less and takes the
  one with the smaller worst case. A property test found prices where the textbook limit is
  not the better of the two.
- D18. A keep-alive ping is billed `keepAliveOutputTokens` (default 1) output tokens on top of
  the read: a request cannot ask for zero output.
- D25. Keep-alive requests are part of a recorded session. A harness that sent them was billed
  for them, and the next request found a cache it would otherwise not have found; a replay
  without them prices a different session. The trace therefore carries them as `ping` lines
  and `replay` applies them (R8). `reprice` sends them as recorded under the other assignment,
  so repricing with the recorded models gives the recorded bill; a ping that reaches a model
  with nothing alive costs nothing, which is what happens to most of them once the models
  change. The hindsight optimum and the policies choose models only. Their ledgers hold no
  pings, and their totals are therefore not a lower bound for a harness that also keeps caches
  alive: in `examples/harness.mjs` the live run with pings costs less than the optimum over
  models without them. Searching over pings as well is on the roadmap.

## 10. Synthetic corpus

There is no public corpus of agent sessions with prompt structure, timing and tier needs, so
the experiments run on generated sessions. `synthesize({ scenario, seed })` is deterministic
and every session carries `meta.synthetic = true`. A scenario is a parameter set
(`ScenarioParams` in `src/synth.ts`):

- session length (uniform), system and tools sizes, first user message;
- per turn: a tool result (log-normal tokens) and an output (log-normal tokens);
- the pause before a turn: a tool-call pause (uniform) or, with `idleProbability`, an idle gap
  (log-normal) standing for a person or a build;
- phases: stretches of turns with one minimum tier; the kind of the next phase is drawn by
  weight (never the same twice in a row) and its length is geometric;
- compaction at a prompt size: a summarisation request, then a rewritten prompt;
- worker subagents: with `spawnProbability` a turn spawns a worker that either forks the
  parent's prompt or starts from a written brief, runs for a uniform number of turns below
  tier 3 and is recorded as its own session with `parent` set.

Three packs ship: `interactive` (8-30 turns, no compaction), `implementation` (120-260 turns,
compaction at 150,000 tokens) and `mission` (320-520 turns, idle gaps with a 7-minute median,
compaction at 160,000 tokens, workers). The parameter values are stated in `SCENARIOS`; they
were chosen to look like ordinary software-engineering agent sessions, not fitted to data.

- D19. Sessions are recorded on one model (the top tier by default) with a `minTier` per turn.
  The experiments then ask what other assignments would have cost. This keeps the question
  apart from answer quality, which the tool does not model.

## 11. Experiments

`warm-prefix bench` regenerates `bench/results/` from a seed. Everything except the timings in
E6 and E8 is deterministic. Each result file states its setup, the command that regenerates it, and
the date and machine it was produced on. `--smoke` runs every experiment at a small size to
check that it still runs; its numbers are not meant to be read.

## 12. Usage-log adapters

`src/adapters.ts` reads six log shapes into one record per request and builds a trace from the
records: messages-style usage with separate cache write and read counts, chat-completions-
and responses-style usage with a cached part of the prompt, converse-style camel-case counts,
generateContent-style usage metadata, and OpenTelemetry GenAI spans. The formats differ in
two things only: whether the input count includes the cached tokens, and whether cache writes
are reported at all. The rules are listed in `docs/TRACE.md`.

- D28. A format that reports no cache writes (chat, responses, generate) imports with zero
  written tokens. Under an explicit-breakpoint profile `reconcile` then shows a difference on
  every turn that wrote; such logs are meant to be read with an automatic-cache profile.

- D20. Reconstruction from usage is append-only by default. A usage log carries sizes, not
  content, so a prompt that did not shrink is taken to be the previous prompt plus new
  material. A provider read that falls short of the previous prompt on such a turn is not
  turned into a guessed rewrite: the trace stays append-only and `reconcile` reports the
  shortfall. Guessing would hide exactly the cache misses the tool exists to find.
- D21. A prompt that shrank is a rewrite at the reported read. The provider read that many
  leading tokens from its cache, so they were unchanged; anything beyond is unknown and is
  taken as replaced. This is the smallest kept prefix consistent with the log, so imported
  traces never credit a counterfactual with cache reuse the log does not support.
- D22. The first prompt's cached part is the `system` segment, cut at the shallowest later
  rewrite. That puts the replay's stable breakpoint where the provider demonstrably had an
  entry. The breakpoints of the real harness are unknown and are not inferred.
- D23. Timestamps: a field whose name ends in `Ms` is milliseconds; otherwise numbers below
  1e11 are epoch seconds and larger ones milliseconds; strings are ISO 8601. A request without
  a usable start time is an error, not a guess, because cache expiry depends on it.

## 13. Hardening

`test/hardening.test.ts` covers the inputs real logs produce.

- Malformed traces: a table of bad lines with the line number and field each must report, and
  a property that damages serialized traces (deleted and inserted characters, truncation,
  swapped and duplicated lines, numbers replaced by other JSON values) and requires that
  parsing either succeeds or fails with a `TraceError`, and that whatever parses is priced or
  rejected with one of the documented error types. A leading byte order mark is ignored.
- Clocks: any sequence of start and end times gives the ledger of the clamped clock (start
  never before the previous start, end never before its own start) with one warning per
  adjustment. A start that is moved forward usually leaves the recorded end behind it, which
  is a second adjustment and a second warning for the same turn. An entry is alive strictly
  before its expiry: a gap of the lifetime minus one millisecond reads, a gap of exactly the
  lifetime does not.
- Empty blocks: adding zero-token blocks to a session changes no token count and no cost under
  anchored placement. The property holds for padding that is a function of the preceding
  prompt, which is what a real harness produces (an empty tool result is empty every time).
- Long sessions: a generated 10,000-turn session and 10,000 turns that only ever append are
  each replayed inside a time bound of one second, and every ledger total is recomputed with
  BigInt from token counts and prices.
- Seeds: every property of a run draws from one fast-check seed, fixed by default
  (`test/setup.ts`). A reader's first `npm test` therefore runs exactly the cases CI ran and
  cannot fail on a new one. Exploration is kept apart from that run: the second CI job takes
  its run number as the seed, and `WARM_PREFIX_FC_SEED` sweeps any range. A case found that way
  is written out as a test of its own.
- Termination: no function of the library searches without a bound. The closed-form
  break-even search (D15) is tested on polynomials whose leading terms are rounding residues,
  where the roots lie anywhere up to far beyond 2^53, and on the session that first showed
  the case (`test/fixtures/policy-equal-read-price.json`), which every policy has to finish.
- Unknown names: `replay` and `reconcile` reject a model the profile lacks and name the
  profile's models and the alias option. `optimalSchedule` and `regret` assign the profile's
  own models and never read the recorded names, so they need no mapping.
- Money: every component of every ledger is recomputed with BigInt from token counts and
  prices, and a total past the exact range (section 2) throws instead of rounding. One session
  never gets there; a caller adding up a corpus should sum per-session totals in a wider type.

## 14. Recorded profiles

`profiles/claude-api-2026-12-30.json` holds list prices and caching rules read from the two
pages named in its `sources` on the date in its id.

- D24. A recorded profile lists only models with one price per token class. A model whose
  price depends on prompt length is left out, not approximated by its lower rate, until the
  profile format can express the step. Tier numbers in a recorded profile order the models by
  list price; they exist for `minTier` and are not a statement about quality. A profile with
  `"synthetic": false` and no `sources` is rejected, and every result prints the as-of date, so
  that a recorded sheet is never read as a current price.

## 15. Command line behaviour

Exit status 0 on success, 1 on bad input (one line on stderr, no stack trace), 2 on a usage
error (the message and the command's usage on stderr). `reconcile` exits 1 when the predicted
and reported usage differ on any turn, so it can gate a profile in CI. Results go to stdout
and remarks to stderr, so `import` can be piped. A reader that closes the pipe early
(`warm-prefix replay trace.jsonl | head`) ends the program quietly. `test/e2e.test.ts` checks
all of this on the built program, run as a child process.

`replay` lists a keep-alive request as a `ping` row under the turn it follows; the running total
counts it. The HTML report draws the pings sent after a turn as a fifth part of that turn's
bar, marks each on the lane of its model, and extends what the lane shows as cached to the
lifetime the ping restarted. Money in the report is rounded the same exact way as on the
command line.

`bench` writes one Markdown and one JSON file per experiment and an index of the directory. The
index is rebuilt from every result file found there, so `bench --only E1` replaces one
experiment and keeps the others listed; when the files come from different runs the index
says so per row instead of printing one date and machine for all of them.

Prose in what the commands print breaks at 88 columns with an indented continuation, the
width a code block on GitHub shows without cutting it off. A table is as wide as its columns
and `--json` output is not broken. The same limit holds for the code blocks of the Markdown
files, where `test/docs.test.ts` enforces it; a JSONL example is exempt, because a record is
one line whatever its length.

A message about the content of a file starts with the path of the file, and a usage error
names the option it is about. A count of tokens or turns that is negative is refused, not
passed on to the arithmetic.

The results figure of the README is a file of the repository, `docs/figures/regret.svg`, drawn
by `bench/figure.mjs` from `bench/results/E2.json` with no dependency. It prints the committed
ratios beside the marks and says on its face that the sessions are synthetic.
`test/figure.test.ts` compares the file with what the script draws, so the figure cannot lag
behind the results it shows. The same test compares the table of `docs/PAPER.md` with that
result file; the report cites only sources that were opened when it was written.
