# Trace format

Schema id: `warm-prefix.trace/1`

A trace file is JSON Lines (UTF-8, one JSON object per line, blank lines ignored). It holds one
or more sessions. Each session starts with a `session` line and is followed by its `turn`
lines in the order the requests were sent. A `ping` line after a turn records a keep-alive
request sent before the next one.

```jsonl
{"type":"session","schema":"warm-prefix.trace/1","id":"main"}
{"type":"turn","startMs":0,"endMs":8000,"model":"syn-large","keep":0,"append":[{"kind":"system","tokens":1800,"hash":"sys-v1"},{"kind":"tools","tokens":1200,"hash":"tools-v1"},{"kind":"user","tokens":400,"hash":"u0"}],"outputTokens":250}
{"type":"turn","startMs":30000,"endMs":36000,"model":"syn-large","keep":3,"append":[{"kind":"assistant","tokens":250,"hash":"a0"},{"kind":"tool_result","tokens":900,"hash":"r1"}],"outputTokens":300}
```

The version is part of the schema id. A file with another schema id is rejected; there is no
silent upgrade. Fields not listed here are ignored on read and dropped on write.

## Session line

| Field    | Type   | Required | Meaning                                                                                                                     |
| -------- | ------ | -------- | --------------------------------------------------------------------------------------------------------------------------- |
| `type`   | string | yes      | `"session"`                                                                                                                 |
| `schema` | string | yes      | `"warm-prefix.trace/1"`                                                                                                     |
| `id`     | string | yes      | Unique within the file.                                                                                                     |
| `parent` | object | no       | Present on subagent sessions: `{ "session": <parent id>, "turn": <index of the spawning turn>, "mode": "fork" \| "spec" }`. |
| `meta`   | object | no       | Free-form. The generator records its parameters and the label `"synthetic": true` here.                                     |

## Turn line

A turn is one model request and its response.

| Field          | Type    | Required | Meaning                                                                                                                                                                                              |
| -------------- | ------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`         | string  | yes      | `"turn"`                                                                                                                                                                                             |
| `startMs`      | number  | yes      | Time the request was sent, in milliseconds. Any epoch; only differences matter.                                                                                                                      |
| `endMs`        | number  | yes      | Time the response finished.                                                                                                                                                                          |
| `model`        | string  | yes      | Model that ran the turn. Must be a model id of the profile used for pricing, or be mapped to one with an alias.                                                                                      |
| `keep`         | integer | \*       | Number of leading segments of the previous turn's prompt that this prompt retains. `0` on the first turn.                                                                                            |
| `append`       | array   | \*       | Segments that follow the retained ones.                                                                                                                                                              |
| `segments`     | array   | \*       | Alternative to `keep`/`append`: the full ordered prompt. Converted on read by taking the longest common prefix with the previous prompt.                                                             |
| `outputTokens` | integer | yes      | Tokens generated.                                                                                                                                                                                    |
| `toolWaitMs`   | integer | no       | Tool or idle time after `endMs` before the next request. Informational: expiry is always computed from `startMs`/`endMs`.                                                                            |
| `minTier`      | integer | no       | Minimum capability tier a model needs for this turn. Compared with `tier` in the profile.                                                                                                            |
| `lifetime`     | string  | no       | Cache lifetime class used for this turn's cache writes. Defaults to the profile's `defaultLifetime`.                                                                                                 |
| `compaction`   | object  | no       | Marks a turn whose prefix was rewritten: `{ "droppedTokens": n, "summaryTokens": n }`. The rewrite itself is expressed by `keep`/`append`; this is annotation.                                       |
| `summarizer`   | boolean | no       | `true` on the request that wrote the summary which the next turn's compaction installs; its last appended segment is the summarisation instruction. Lets `recompact` remove or re-place compactions. |
| `spawns`       | array   | no       | Subagents started by this turn: `[{ "childSession": <id>, "mode": "fork" \| "spec" }]`.                                                                                                              |
| `usage`        | object  | no       | Provider-reported usage, for `reconcile`. See below.                                                                                                                                                 |

\* Either `segments`, or `keep` and `append`. Writers should prefer `keep`/`append`: a session of
T turns then has O(T) segments in the file instead of O(T^2).

### Segment

```json
{ "kind": "tool_result", "tokens": 900, "hash": "r1" }
```

- `kind`: one of `system`, `tools`, `history`, `assistant`, `user`, `tool_result`, `summary`,
  `other`. The leading run of `system` and `tools` segments is the stable prefix; a cache
  breakpoint is placed at its end.
- `tokens`: non-negative integer. Zero is allowed. An empty block never changes a price under
  the default breakpoint placement; under `tail` placement it counts towards the provider's
  lookback window like any other block.
- `hash`: any non-empty string that identifies the content. Two segments are the same block
  when they have the same `kind` and `hash` and follow the same prefix. Nothing about the
  content can be recovered from a trace, and nothing needs to be: only equality matters. The
  same `kind` and `hash` at the same position with a different `tokens` value is an error.

Prefix matching is positional. A prompt prefix is cached under the sequence of
(`kind`, `hash`) pairs from the first segment to a breakpoint, so changing an early segment
invalidates everything after it, exactly as a provider's prefix cache does.

### Usage

```json
{
  "inputTokens": 0,
  "cacheWriteTokens": 1150,
  "cacheReadTokens": 3400,
  "outputTokens": 300
}
```

`inputTokens` counts prompt tokens billed at the full input price, that is neither read from
nor written to the cache. The three input fields sum to the prompt size. The adapters in
`src/adapters.ts` convert common provider usage objects to this shape.

## Ping line

A keep-alive is a request that re-reads what one model has cached of the current prompt, so
that its lifetime starts again while nothing else is being sent. The provider bills it and it
changes what the next request finds, so a harness that sends keep-alives must record them.

```jsonl
{
  "type": "ping",
  "atMs": 290000,
  "model": "syn-large"
}
```

| Field   | Type   | Required | Meaning                                                                                |
| ------- | ------ | -------- | -------------------------------------------------------------------------------------- |
| `type`  | string | yes      | `"ping"`                                                                               |
| `atMs`  | number | yes      | Time the ping was sent, on the same clock as the turns.                                |
| `model` | string | yes      | Model whose cache it refreshes. It need not be the model of the turn the ping follows. |

A ping belongs to the turn line above it and must come after at least one turn. Its time has
to lie between the start of that turn and the start of the next; one that does not is ignored
with a warning. In memory the pings of a session are `keepAlives: [{ afterTurn, atMs, model }]`.

A ping is priced by rule R8 of [DESIGN.md](DESIGN.md): it reads the deepest prefix of the last
prompt that is still alive on its model, at the cached-read price, plus one output token. One
that finds nothing alive costs nothing. `replay` and `reconcile` apply recorded pings; `reprice`
sends them as recorded under the other assignment; the hindsight optimum and the policies
decide models only and run without them.

## Time

`startMs` and `endMs` may be any numbers; fractions are rounded to whole milliseconds. Cache
expiry needs a clock that does not run backwards. If a turn starts before the previous turn
started, its start is moved up to the previous start, and an end before its own start is moved
up to the start. Each adjustment is listed in the ledger's `warnings`.

## Subagents

A subagent is a separate session in the same file with a `parent` reference; the spawning turn
lists it under `spawns`. A forked child's first prompt repeats the parent's segments (same
kinds and hashes), a spec child's first prompt is new content. Sessions are priced
independently, each against its own cache state: `warm-prefix replay --session <id>` selects
one. Pricing a fork against the parent's warm cache is covered by the fork-versus-spec
break-even (`warm-prefix breakeven`), not by cross-session replay.

## Importing usage logs

Most harnesses already log what the provider returned for each request: a model name, a time
and a usage object. `warm-prefix import <log> --format <name>` turns such a log
into a trace, so that `reconcile`, `replay` and the counterfactual commands can run on it.

| `--format`  | One request is                                                                                               | Token fields read                                                                                                                                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messages`  | a response object with a `usage` object, bare or under `response`, `message`, `body`, `data` or `result`     | `input_tokens` (uncached remainder), `cache_creation_input_tokens`, `cache_read_input_tokens`, `output_tokens`; the 5-minute and 1-hour split under `cache_creation` selects the lifetime class                                                    |
| `chat`      | a chat-completion object with a `usage` object, bare or wrapped as above                                     | `prompt_tokens` (cached tokens included), `prompt_tokens_details.cached_tokens`, `completion_tokens`                                                                                                                                               |
| `responses` | a response object or a stream event that wraps one (`response.completed`), with a `usage` object             | `input_tokens` (cached tokens included), `input_tokens_details.cached_tokens`, `output_tokens` (reasoning tokens included)                                                                                                                         |
| `converse`  | an invocation record with a `usage` object, the model as `modelId` and the latency under `metrics.latencyMs` | `inputTokens` (uncached remainder), `cacheWriteInputTokens`, `cacheReadInputTokens`, `outputTokens`                                                                                                                                                |
| `generate`  | a response with a `usageMetadata` object, the model as `modelVersion` and the time as `createTime`           | `promptTokenCount` (cached tokens included), `cachedContentTokenCount`, `candidatesTokenCount` plus `thoughtsTokenCount` as output                                                                                                                 |
| `otel`      | a span with `gen_ai.usage.input_tokens`, in OTLP/JSON (`resourceSpans`) or as a flat list of spans           | `gen_ai.usage.input_tokens` (cache tokens included unless `--input-excludes-cache`), `gen_ai.usage.cache_read.input_tokens`, `gen_ai.usage.cache_write.input_tokens` (or `gen_ai.usage.cache_creation.input_tokens`), `gen_ai.usage.output_tokens` |

The log may be JSON Lines, a JSON array or one JSON object. Every request needs a model and a
start time (`timestamp`, `created`, `start_time` and similar; ISO 8601, epoch seconds or epoch
milliseconds; span times in nanoseconds). An end time or a duration is used when present.
Requests are grouped into sessions by `session_id`, `conversation_id`, `thread_id` (or
`gen_ai.conversation.id`, then the trace id, for spans); a log without any becomes one session.
Entries without usage (tool results, user messages, tool-execution spans) are skipped and
counted. A response id that appears twice (a streamed partial and its final form) is merged,
and a span whose descendants carry usage is treated as an aggregate and dropped.

A usage log says how large each prompt was and how much of it the provider read from or wrote
to its cache. It does not say what the prompt contained, so the prompt structure is
reconstructed under four rules:

1. Requests of one session are ordered by start time; ties keep log order.
2. The first prompt is a `system` segment holding what the provider cached (written or read)
   followed by a `user` segment holding the uncached remainder.
3. A prompt at least as long as the previous one is the previous prompt plus an `assistant`
   segment of at most the previous output size plus an `other` segment for the rest.
4. A shorter prompt is a rewrite (compaction, a rewind, a dropped tool result). It keeps as
   many leading tokens of the previous prompt as the provider reported reading and replaces
   the rest. Earlier segments are split at that point so that the kept part ends on a segment
   boundary.

Every turn keeps the provider's numbers under `usage`, so `warm-prefix reconcile` on the
imported trace compares the profile's rules with what was billed, turn by turn.

What this cannot recover: an edit in the middle of a prompt that leaves it longer (rule 3
treats it as an append; `reconcile` then shows a read shortfall on that turn), prompts that
differ in content but not in size, and where the harness placed its cache breakpoints. Under an
explicit-breakpoint profile the replay assumes breakpoints at the stable prefix, at the tail
and at the deepest live entry, so a provider read that ends anywhere else shows up as a
difference in `reconcile` instead of being silently absorbed. A trace written by the harness
itself, with real segment hashes, has none of these limits and is always preferable.

## Validation errors

Parsing stops at the first error with the line number, for example:

```text
line 14: not valid JSON (Unexpected token } in JSON at position 71)
line 9.append[1].tokens must be a non-negative integer, got -3
line 22.keep is 40 but the previous prompt has only 12 segments
```

A model name that the profile does not know is reported when the trace is priced, together
with the model ids the profile does have.

A leading byte order mark is ignored. Blank lines are skipped. A session with no turns is valid
and costs nothing.
