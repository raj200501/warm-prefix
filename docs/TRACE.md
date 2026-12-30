# Trace format

Schema id: `warm-prefix.trace/1`

A trace file is JSON Lines (UTF-8, one JSON object per line, blank lines ignored). It holds one
or more sessions. Each session starts with a `session` line and is followed by its `turn`
lines in the order the requests were sent.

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
- `tokens`: non-negative integer. Zero is allowed.
- `hash`: any non-empty string that identifies the content. Two segments are the same block
  when they have the same `kind` and `hash` and follow the same prefix. Nothing about the
  content can be recovered from a trace, and nothing needs to be: only equality matters. The
  same `kind` and `hash` at the same position with a different `tokens` value is an error.

Prefix matching is positional. A prompt prefix is cached under the sequence of
(`kind`, `hash`) pairs from the first segment to a breakpoint, so changing an early segment
invalidates everything after it, exactly as a provider's prefix cache does.

### Usage

```json
{ "inputTokens": 0, "cacheWriteTokens": 1150, "cacheReadTokens": 3400, "outputTokens": 300 }
```

`inputTokens` counts prompt tokens billed at the full input price, that is neither read from
nor written to the cache. The three input fields sum to the prompt size. The adapters in
`src/adapters.ts` convert common provider usage objects to this shape.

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

## Validation errors

Parsing stops at the first error with the line number, for example:

```text
line 14: not valid JSON (Unexpected token } in JSON at position 71)
line 9.append[1].tokens must be a non-negative integer, got -3
line 22.keep is 40 but the previous prompt has only 12 segments
```

A model name that the profile does not know is reported when the trace is priced, together
with the model ids the profile does have.
