/**
 * Adapters: turn provider usage logs into traces.
 *
 * A usage log has token counts per request, not the prompt, so the prompt structure is
 * reconstructed under the rules of `sessionsFromUsage` (also in docs/TRACE.md, "Importing
 * usage logs"). Every turn keeps the provider-reported usage, so `reconcile` shows where the
 * reconstruction, the cache rules of a profile and the provider's own numbers disagree.
 */
import { TraceError } from './prefix.js';
import { stripBom } from './trace.js';
import { TRACE_SCHEMA, type Segment, type Session, type Turn, type Usage } from './types.js';

/** One model request as read from a usage log. */
export interface UsageRecord {
  /** Session the request belongs to. Records without one share `ImportOptions.sessionId`. */
  session?: string;
  startMs: number;
  endMs: number;
  model: string;
  usage: Usage;
  /** Lifetime class of this request's cache writes, when the log says. */
  lifetime?: string;
}

export interface ImportOptions {
  /** Session id for records that carry none. Default "imported". */
  sessionId?: string;
  /**
   * OpenTelemetry spans only: whether `gen_ai.usage.input_tokens` already includes the cache
   * read and cache write counts (the semantic conventions say it does). Default true.
   */
  inputIncludesCache?: boolean;
}

export interface ImportResult {
  sessions: Session[];
  /** Requests converted to turns. */
  records: number;
  /** Log entries skipped because they carry no usage (or, for spans, are not model requests). */
  skipped: number;
  /** Entries dropped because a later entry repeated their response id or they aggregate children. */
  merged: number;
  /** Turns whose prompt was shorter than the previous one and so were treated as rewrites. */
  rewrites: number;
}

export const IMPORT_FORMATS = [
  'messages',
  'chat',
  'responses',
  'converse',
  'generate',
  'otel',
] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

type Obj = Record<string, unknown>;

function isObject(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** A whole number of tokens, or a TraceError naming the field. Missing counts are zero. */
function tokens(x: unknown, where: string): number {
  if (x === undefined || x === null) return 0;
  const n = typeof x === 'string' && x.trim() !== '' ? Number(x) : x;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new TraceError(`${where} must be a non-negative whole number, got ${JSON.stringify(x)}`);
  }
  return n;
}

/**
 * Milliseconds from a timestamp: an ISO 8601 string, or a number that is taken as seconds when
 * it is below 1e11 (year 5138 in seconds, 1973 in milliseconds) and as milliseconds otherwise.
 */
function millis(x: unknown, where: string): number | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x === 'number' && Number.isFinite(x)) {
    return Math.round(Math.abs(x) < 1e11 ? x * 1000 : x);
  }
  if (typeof x === 'string' && x.trim() !== '') {
    const numeric = Number(x);
    if (Number.isFinite(numeric)) return millis(numeric, where);
    const parsed = Date.parse(x);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new TraceError(`${where} is not a timestamp: ${JSON.stringify(x)}`);
}

function first(o: Obj, keys: readonly string[]): unknown {
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

/** Like `millis`, except that a key ending in "Ms" holds milliseconds whatever its size. */
function timeOf(o: Obj, keys: readonly string[], where: string): number | undefined {
  for (const k of keys) {
    const v = o[k];
    if (v === undefined || v === null) continue;
    if (k.endsWith('Ms') && typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
    return millis(v, `${where} (${k})`);
  }
  return undefined;
}

/** Log entries of a JSON Lines file, a JSON array, or a single JSON object. */
export function parseLog(text: string): { entries: unknown[]; where: (i: number) => string } {
  const trimmed = text.trim();
  if (trimmed === '') throw new TraceError('the log is empty');
  if (trimmed.startsWith('[') || (trimmed.startsWith('{') && !/\}\s*\r?\n\s*\{/.test(trimmed))) {
    try {
      const whole: unknown = JSON.parse(trimmed);
      const entries = Array.isArray(whole) ? whole : [whole];
      return { entries, where: (i) => `entry ${String(i + 1)}` };
    } catch (err) {
      // A one-line JSONL file with a syntax error ends up here as well.
      if (trimmed.startsWith('[') || !trimmed.includes('\n')) {
        throw new TraceError(`the log is not valid JSON (${(err as Error).message})`);
      }
    }
  }
  const entries: unknown[] = [];
  const lineOf: number[] = [];
  stripBom(text)
    .split(/\r?\n/)
    .forEach((line, idx) => {
      if (line.trim() === '') return;
      try {
        entries.push(JSON.parse(line));
      } catch (err) {
        throw new TraceError(`line ${String(idx + 1)}: not valid JSON (${(err as Error).message})`);
      }
      lineOf.push(idx + 1);
    });
  return { entries, where: (i) => `line ${String(lineOf[i] ?? i + 1)}` };
}

const WRAPPERS = ['response', 'message', 'body', 'data', 'result'] as const;
const SESSION_KEYS = [
  'session_id',
  'sessionId',
  'conversation_id',
  'conversationId',
  'thread_id',
  'session',
] as const;
const START_KEYS = [
  'startMs',
  'start_time',
  'started_at',
  'request_time',
  'timestamp',
  'created_at',
  'created',
  'createTime',
  'create_time',
  'time',
] as const;
const MODEL_KEYS = ['model', 'modelId', 'model_id', 'modelVersion'] as const;
const END_KEYS = ['endMs', 'end_time', 'ended_at', 'completed_at', 'response_time'] as const;
const DURATION_KEYS = ['duration_ms', 'durationMs', 'latency_ms', 'latencyMs', 'elapsed_ms'];

interface Located {
  outer: Obj;
  inner: Obj;
  usage: Obj;
}

/** Finds the usage object of a log entry: at the top level or one wrapper down. */
function locate(entry: unknown, usageKey: string): Located | undefined {
  if (!isObject(entry)) return undefined;
  if (isObject(entry[usageKey])) return { outer: entry, inner: entry, usage: entry[usageKey] };
  for (const key of WRAPPERS) {
    const inner = entry[key];
    if (isObject(inner) && isObject(inner[usageKey])) {
      return { outer: entry, inner, usage: inner[usageKey] };
    }
  }
  return undefined;
}

function common(
  at: Located,
  usage: Usage,
  where: string,
): { record: UsageRecord; id: string | undefined } {
  const model = first(at.inner, MODEL_KEYS) ?? first(at.outer, MODEL_KEYS);
  if (typeof model !== 'string' || model === '') {
    throw new TraceError(`${where}: no "model" next to the usage object`);
  }
  const start =
    timeOf(at.outer, START_KEYS, `${where}: timestamp`) ??
    timeOf(at.inner, START_KEYS, `${where}: timestamp`);
  if (start === undefined) {
    throw new TraceError(
      `${where}: no timestamp; expected one of ${START_KEYS.join(', ')} (ISO 8601, seconds or milliseconds)`,
    );
  }
  let end =
    timeOf(at.outer, END_KEYS, `${where}: end time`) ??
    timeOf(at.inner, END_KEYS, `${where}: end time`);
  if (end === undefined) {
    // Converse-style responses carry the latency one level down, under "metrics".
    const metrics = isObject(at.inner['metrics']) ? at.inner['metrics'] : at.outer['metrics'];
    const d =
      first(at.outer, DURATION_KEYS) ??
      first(at.inner, DURATION_KEYS) ??
      (isObject(metrics) ? first(metrics, DURATION_KEYS) : undefined);
    end = d === undefined ? start : start + tokens(d, `${where}: duration`);
  }
  const record: UsageRecord = { startMs: start, endMs: Math.max(start, end), model, usage };
  const session = first(at.outer, SESSION_KEYS) ?? first(at.inner, SESSION_KEYS);
  if (typeof session === 'string' && session !== '') record.session = session;
  else if (typeof session === 'number') record.session = String(session);
  const id =
    first(at.inner, ['id', 'responseId']) ??
    first(at.outer, ['request_id', 'requestId', 'id', 'responseId']);
  return { record, id: typeof id === 'string' && id !== '' ? id : undefined };
}

interface Collected {
  records: UsageRecord[];
  skipped: number;
  merged: number;
}

/** Runs `convert` over the log; an entry that repeats a response id replaces the earlier one. */
function collect(
  text: string,
  convert: (at: Located, where: string) => { record: UsageRecord; id: string | undefined },
  usageKey = 'usage',
): Collected {
  const { entries, where } = parseLog(text);
  const records: UsageRecord[] = [];
  const byId = new Map<string, number>();
  let skipped = 0;
  let merged = 0;
  entries.forEach((entry, i) => {
    const at = locate(entry, usageKey);
    if (!at) {
      skipped++;
      return;
    }
    const { record, id } = convert(at, where(i));
    const seen = id === undefined ? undefined : byId.get(id);
    if (seen !== undefined) {
      // Streaming logs repeat a response with cumulative usage: the last entry is the total.
      const earlier = records[seen]!;
      records[seen] = { ...record, startMs: Math.min(earlier.startMs, record.startMs) };
      records[seen].endMs = Math.max(earlier.endMs, record.endMs);
      merged++;
      return;
    }
    if (id !== undefined) byId.set(id, records.length);
    records.push(record);
  });
  return { records, skipped, merged };
}

/**
 * Messages-style usage: `input_tokens` (uncached remainder), `cache_creation_input_tokens`,
 * `cache_read_input_tokens`, `output_tokens`, and optionally `cache_creation` with the write
 * split by lifetime (`ephemeral_5m_input_tokens`, `ephemeral_1h_input_tokens`).
 */
export function recordsFromMessagesLog(text: string): Collected {
  return collect(text, (at, where) => {
    const u = at.usage;
    const usage: Usage = {
      inputTokens: tokens(u['input_tokens'], `${where}: usage.input_tokens`),
      cacheWriteTokens: tokens(
        u['cache_creation_input_tokens'],
        `${where}: usage.cache_creation_input_tokens`,
      ),
      cacheReadTokens: tokens(
        u['cache_read_input_tokens'],
        `${where}: usage.cache_read_input_tokens`,
      ),
      outputTokens: tokens(u['output_tokens'], `${where}: usage.output_tokens`),
    };
    const out = common(at, usage, where);
    const split = u['cache_creation'];
    if (isObject(split)) {
      const short = tokens(split['ephemeral_5m_input_tokens'], `${where}: cache_creation 5m`);
      const long = tokens(split['ephemeral_1h_input_tokens'], `${where}: cache_creation 1h`);
      // A turn has one lifetime class: the one that holds most of its written tokens.
      if (long > short) out.record.lifetime = '1h';
    }
    return out;
  });
}

/**
 * Chat-completions-style usage: `prompt_tokens` (whole prompt), `completion_tokens` and
 * `prompt_tokens_details.cached_tokens`. There is no separate cache write count.
 */
export function recordsFromChatLog(text: string): Collected {
  return collect(text, (at, where) => {
    const u = at.usage;
    const prompt = tokens(u['prompt_tokens'], `${where}: usage.prompt_tokens`);
    const details = u['prompt_tokens_details'];
    const cached = isObject(details)
      ? tokens(details['cached_tokens'], `${where}: usage.prompt_tokens_details.cached_tokens`)
      : 0;
    const usage: Usage = {
      inputTokens: splitPrompt(prompt, cached, where, ['prompt_tokens', 'cached_tokens']),
      cacheWriteTokens: 0,
      cacheReadTokens: cached,
      outputTokens: tokens(u['completion_tokens'], `${where}: usage.completion_tokens`),
    };
    return common(at, usage, where);
  });
}

/** The prompt total and its cached part, as formats that report the whole prompt give them. */
function splitPrompt(
  prompt: number,
  cached: number,
  where: string,
  names: [string, string],
): number {
  if (cached > prompt) {
    throw new TraceError(
      `${where}: ${names[1]} (${String(cached)}) exceeds ${names[0]} (${String(prompt)})`,
    );
  }
  return prompt - cached;
}

/**
 * Responses-style usage: `input_tokens` (whole prompt), `input_tokens_details.cached_tokens`
 * and `output_tokens` (reasoning tokens included). There is no separate cache write count.
 */
export function recordsFromResponsesLog(text: string): Collected {
  return collect(text, (at, where) => {
    const u = at.usage;
    const prompt = tokens(u['input_tokens'], `${where}: usage.input_tokens`);
    const details = u['input_tokens_details'];
    const cached = isObject(details)
      ? tokens(details['cached_tokens'], `${where}: usage.input_tokens_details.cached_tokens`)
      : 0;
    const usage: Usage = {
      inputTokens: splitPrompt(prompt, cached, where, ['input_tokens', 'cached_tokens']),
      cacheWriteTokens: 0,
      cacheReadTokens: cached,
      outputTokens: tokens(u['output_tokens'], `${where}: usage.output_tokens`),
    };
    return common(at, usage, where);
  });
}

/**
 * Converse-style usage: `inputTokens` (uncached remainder), `cacheWriteInputTokens`,
 * `cacheReadInputTokens` and `outputTokens`, with the model as `modelId` and the latency
 * under `metrics.latencyMs`.
 */
export function recordsFromConverseLog(text: string): Collected {
  return collect(text, (at, where) => {
    const u = at.usage;
    const usage: Usage = {
      inputTokens: tokens(u['inputTokens'], `${where}: usage.inputTokens`),
      cacheWriteTokens: tokens(u['cacheWriteInputTokens'], `${where}: usage.cacheWriteInputTokens`),
      cacheReadTokens: tokens(u['cacheReadInputTokens'], `${where}: usage.cacheReadInputTokens`),
      outputTokens: tokens(u['outputTokens'], `${where}: usage.outputTokens`),
    };
    return common(at, usage, where);
  });
}

/**
 * generateContent-style usage metadata: `promptTokenCount` (whole prompt),
 * `cachedContentTokenCount`, and `candidatesTokenCount` plus `thoughtsTokenCount` as output.
 * The usage object is called `usageMetadata` and the model `modelVersion`.
 */
export function recordsFromGenerateLog(text: string): Collected {
  return collect(
    text,
    (at, where) => {
      const u = at.usage;
      const prompt = tokens(u['promptTokenCount'], `${where}: usageMetadata.promptTokenCount`);
      const cached = tokens(
        u['cachedContentTokenCount'],
        `${where}: usageMetadata.cachedContentTokenCount`,
      );
      const usage: Usage = {
        inputTokens: splitPrompt(prompt, cached, where, [
          'promptTokenCount',
          'cachedContentTokenCount',
        ]),
        cacheWriteTokens: 0,
        cacheReadTokens: cached,
        outputTokens:
          tokens(u['candidatesTokenCount'], `${where}: usageMetadata.candidatesTokenCount`) +
          tokens(u['thoughtsTokenCount'], `${where}: usageMetadata.thoughtsTokenCount`),
      };
      return common(at, usage, where);
    },
    'usageMetadata',
  );
}

interface Span {
  id: string | undefined;
  parent: string | undefined;
  trace: string | undefined;
  startMs: number | undefined;
  endMs: number | undefined;
  attributes: Obj;
}

/** Unwraps an OTLP AnyValue ({stringValue|intValue|doubleValue|boolValue}); other values pass. */
function anyValue(v: unknown): unknown {
  if (!isObject(v)) return v;
  for (const key of ['stringValue', 'intValue', 'doubleValue', 'boolValue']) {
    if (v[key] !== undefined) return v[key];
  }
  return v;
}

function attributesOf(raw: unknown): Obj {
  const out: Obj = {};
  if (Array.isArray(raw)) {
    for (const kv of raw) {
      if (isObject(kv) && typeof kv['key'] === 'string') out[kv['key']] = anyValue(kv['value']);
    }
  } else if (isObject(raw)) {
    for (const [k, v] of Object.entries(raw)) out[k] = anyValue(v);
  }
  return out;
}

function nanosToMs(x: unknown, where: string): number | undefined {
  if (x === undefined || x === null) return undefined;
  if (typeof x === 'string' && /^\d+$/.test(x)) return Number(BigInt(x) / 1_000_000n);
  if (typeof x === 'number' && Number.isFinite(x) && x >= 0) return Math.floor(x / 1e6);
  throw new TraceError(`${where} is not a time in nanoseconds: ${JSON.stringify(x)}`);
}

function text(x: unknown): string | undefined {
  return typeof x === 'string' && x !== '' ? x : undefined;
}

function spanOf(raw: Obj, where: string): Span {
  return {
    id: text(first(raw, ['spanId', 'span_id'])),
    parent: text(first(raw, ['parentSpanId', 'parent_span_id', 'parent_id'])),
    trace: text(first(raw, ['traceId', 'trace_id'])),
    startMs:
      nanosToMs(first(raw, ['startTimeUnixNano', 'start_time_unix_nano']), `${where}: start`) ??
      millis(first(raw, ['start_time', 'startTime']), `${where}: start_time`),
    endMs:
      nanosToMs(first(raw, ['endTimeUnixNano', 'end_time_unix_nano']), `${where}: end`) ??
      millis(first(raw, ['end_time', 'endTime']), `${where}: end_time`),
    attributes: attributesOf(raw['attributes']),
  };
}

/** Spans of an OTLP/JSON export ({resourceSpans:[{scopeSpans:[{spans}]}]}) or a flat span list. */
function spansOf(text: string): { spans: Span[]; where: (i: number) => string } {
  const { entries, where } = parseLog(text);
  const spans: Span[] = [];
  const origin: string[] = [];
  entries.forEach((entry, i) => {
    if (!isObject(entry)) return;
    const resources = entry['resourceSpans'] ?? entry['resource_spans'];
    if (!Array.isArray(resources)) {
      spans.push(spanOf(entry, where(i)));
      origin.push(where(i));
      return;
    }
    for (const r of resources) {
      if (!isObject(r)) continue;
      const scopes = r['scopeSpans'] ?? r['scope_spans'];
      if (!Array.isArray(scopes)) continue;
      for (const s of scopes) {
        if (!isObject(s) || !Array.isArray(s['spans'])) continue;
        for (const span of s['spans']) {
          if (!isObject(span)) continue;
          const at = `${where(i)}, span ${String(spans.length + 1)}`;
          spans.push(spanOf(span, at));
          origin.push(at);
        }
      }
    }
  });
  return { spans, where: (i) => origin[i] ?? `span ${String(i + 1)}` };
}

const NOT_A_MODEL_REQUEST = new Set(['execute_tool', 'invoke_agent', 'create_agent', 'embeddings']);

/**
 * OpenTelemetry GenAI spans. A span is a model request when it carries
 * `gen_ai.usage.input_tokens`; a span whose descendant also carries usage is an aggregate and
 * is dropped, so a request is not counted twice.
 */
export function recordsFromOtelSpans(log: string, options: ImportOptions = {}): Collected {
  const includesCache = options.inputIncludesCache ?? true;
  const { spans, where } = spansOf(log);
  const carriesUsage = (s: Span): boolean =>
    s.attributes['gen_ai.usage.input_tokens'] !== undefined &&
    !NOT_A_MODEL_REQUEST.has(String(s.attributes['gen_ai.operation.name'] ?? ''));
  const byId = new Map<string, Span>();
  for (const s of spans) if (s.id !== undefined) byId.set(s.id, s);
  const aggregate = new Set<Span>();
  for (const s of spans) {
    if (!carriesUsage(s)) continue;
    const seen = new Set<Span>([s]);
    let up = s.parent === undefined ? undefined : byId.get(s.parent);
    while (up && !seen.has(up)) {
      if (carriesUsage(up)) aggregate.add(up);
      seen.add(up);
      up = up.parent === undefined ? undefined : byId.get(up.parent);
    }
  }
  const records: UsageRecord[] = [];
  let skipped = 0;
  let merged = 0;
  spans.forEach((s, i) => {
    if (!carriesUsage(s)) {
      skipped++;
      return;
    }
    if (aggregate.has(s)) {
      merged++;
      return;
    }
    const at = where(i);
    const a = s.attributes;
    const input = tokens(a['gen_ai.usage.input_tokens'], `${at}: gen_ai.usage.input_tokens`);
    const read = tokens(
      a['gen_ai.usage.cache_read.input_tokens'],
      `${at}: gen_ai.usage.cache_read.input_tokens`,
    );
    const write = tokens(
      a['gen_ai.usage.cache_write.input_tokens'] ?? a['gen_ai.usage.cache_creation.input_tokens'],
      `${at}: gen_ai.usage.cache_write.input_tokens`,
    );
    if (includesCache && read + write > input) {
      throw new TraceError(
        `${at}: cache read + cache write (${String(read + write)}) exceeds gen_ai.usage.input_tokens (${String(input)}). ` +
          'If this instrumentation reports input tokens without the cached part, import with inputIncludesCache: false (CLI: --input-excludes-cache).',
      );
    }
    const model = text(a['gen_ai.response.model']) ?? text(a['gen_ai.request.model']);
    if (model === undefined) {
      throw new TraceError(`${at}: no gen_ai.response.model or gen_ai.request.model attribute`);
    }
    if (s.startMs === undefined) throw new TraceError(`${at}: span has no start time`);
    const record: UsageRecord = {
      startMs: s.startMs,
      endMs: Math.max(s.startMs, s.endMs ?? s.startMs),
      model,
      usage: {
        inputTokens: includesCache ? input - read - write : input,
        cacheWriteTokens: write,
        cacheReadTokens: read,
        outputTokens: tokens(a['gen_ai.usage.output_tokens'], `${at}: gen_ai.usage.output_tokens`),
      },
    };
    const session = text(a['gen_ai.conversation.id']) ?? text(a['session.id']) ?? s.trace;
    if (session !== undefined) record.session = session;
    const long = tokens(
      a['anthropic.usage.cache_creation.ephemeral_1h_input_tokens'],
      `${at}: ephemeral_1h_input_tokens`,
    );
    const short = tokens(
      a['anthropic.usage.cache_creation.ephemeral_5m_input_tokens'],
      `${at}: ephemeral_5m_input_tokens`,
    );
    if (long > short) record.lifetime = '1h';
    records.push(record);
  });
  return { records, skipped, merged };
}

function promptOf(u: Usage): number {
  return u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens;
}

/**
 * Builds sessions from per-request usage. The prompt structure is not in a usage log, so it is
 * reconstructed:
 *
 *  1. Requests of one session are ordered by start time (ties keep log order).
 *  2. The first prompt is a `system` segment holding what the provider cached (written or
 *     read) followed by a `user` segment holding the uncached remainder. If a later rewrite
 *     kept only part of the cached content, the `system` segment ends there (rule 4).
 *  3. A prompt at least as long as the previous one is the previous prompt plus new content:
 *     an `assistant` segment of up to the previous output size, then an `other` segment.
 *  4. A shorter prompt is a rewrite. It keeps as many leading tokens of the previous prompt as
 *     the provider reported reading from the cache on that request, and the rest is new.
 *     Earlier segments are split at that point so the kept part ends on a segment boundary.
 */
export function sessionsFromUsage(
  records: readonly UsageRecord[],
  options: ImportOptions = {},
): { sessions: Session[]; rewrites: number } {
  const fallback = options.sessionId ?? 'imported';
  const groups = new Map<string, UsageRecord[]>();
  for (const r of records) {
    const id = r.session ?? fallback;
    const list = groups.get(id);
    if (list) list.push(r);
    else groups.set(id, [r]);
  }
  const sessions: Session[] = [];
  let rewrites = 0;
  for (const [id, group] of groups) {
    const ordered = group
      .map((r, i) => ({ r, i }))
      .sort((a, b) => a.r.startMs - b.r.startMs || a.i - b.i)
      .map((x) => x.r);
    const n = ordered.length;
    const size = ordered.map((r) => promptOf(r.usage));
    size.forEach((p, t) => {
      if (p === 0) {
        throw new TraceError(`session "${id}": request ${String(t + 1)} has an empty prompt`);
      }
    });
    // kept[t]: leading tokens of prompt t-1 that prompt t retains.
    const kept = new Array<number>(n).fill(0);
    const rewritten = new Array<boolean>(n).fill(false);
    for (let t = 1; t < n; t++) {
      if (size[t]! >= size[t - 1]!) kept[t] = size[t - 1]!;
      else {
        kept[t] = Math.min(ordered[t]!.usage.cacheReadTokens, size[t]!);
        rewritten[t] = true;
        rewrites++;
      }
    }
    // cuts[j]: offsets inside the content that turn j added where a later rewrite needs a boundary.
    const cuts: number[][] = Array.from({ length: n }, () => []);
    for (let t = 1; t < n; t++) {
      if (!rewritten[t] || kept[t] === 0) continue;
      const k = kept[t]!;
      let j = t - 1;
      while (j > 0 && k <= kept[j]!) j--;
      if (k > kept[j]! && k < size[j]!) cuts[j]!.push(k - kept[j]!);
    }
    const turns: Turn[] = [];
    // End offset of every segment of the current prompt.
    const ends: number[] = [];
    for (let t = 0; t < n; t++) {
      const r = ordered[t]!;
      const added = size[t]! - kept[t]!;
      const bounds = [...new Set(cuts[t]!)].sort((a, b) => a - b);
      // Natural parts of the added content, as [kind, tokens].
      const parts: [Segment['kind'], number][] = [];
      if (t === 0) {
        const cached = r.usage.cacheWriteTokens + r.usage.cacheReadTokens;
        // A later rewrite that kept K tokens of this prompt found a cache entry at K, so a
        // breakpoint sat there: the stable prefix ends at the first such point.
        const stable = bounds.length > 0 ? Math.min(bounds[0]!, cached) : cached;
        parts.push(['system', stable]);
        parts.push(['other', cached - stable]);
        parts.push(['user', r.usage.inputTokens]);
      } else if (rewritten[t]) {
        parts.push(['other', added]);
      } else {
        const reply = Math.min(added, ordered[t - 1]!.usage.outputTokens);
        parts.push(['assistant', reply]);
        parts.push(['other', added - reply]);
      }
      const append: Segment[] = [];
      let offset = 0;
      let piece = 0;
      for (const [kind, total] of parts) {
        const stop = offset + total;
        while (offset < stop) {
          const next = bounds.find((b) => b > offset && b < stop) ?? stop;
          append.push({ kind, tokens: next - offset, hash: `r${String(t)}.${String(piece++)}` });
          offset = next;
        }
      }
      // Segments of the previous prompt that lie within the kept tokens.
      let keep = ends.length;
      if (rewritten[t]) {
        keep = 0;
        while (keep < ends.length && ends[keep]! <= kept[t]!) keep++;
      }
      ends.length = keep;
      let at = keep === 0 ? 0 : ends[keep - 1]!;
      // The splits above put a boundary at every kept length, so nothing is short here; if a
      // boundary were ever missing, the shortfall is carried as new content, not dropped.
      if (at < kept[t]!) {
        append.unshift({ kind: 'other', tokens: kept[t]! - at, hash: `r${String(t)}.kept` });
      }
      for (const s of append) {
        at += s.tokens;
        ends.push(at);
      }
      const turn: Turn = {
        startMs: r.startMs,
        endMs: r.endMs,
        model: r.model,
        keep,
        append,
        outputTokens: r.usage.outputTokens,
        usage: { ...r.usage },
      };
      if (r.lifetime !== undefined) turn.lifetime = r.lifetime;
      turns.push(turn);
    }
    sessions.push({
      schema: TRACE_SCHEMA,
      id,
      meta: {
        imported: true,
        note: 'Prompt structure reconstructed from per-request usage; see docs/TRACE.md.',
      },
      turns,
    });
  }
  return { sessions, rewrites };
}

/** Converts a usage log in one of the supported formats to trace sessions. */
export function importUsageLog(
  text: string,
  format: ImportFormat,
  options: ImportOptions = {},
): ImportResult {
  const readers: Record<ImportFormat, () => Collected> = {
    messages: () => recordsFromMessagesLog(text),
    chat: () => recordsFromChatLog(text),
    responses: () => recordsFromResponsesLog(text),
    converse: () => recordsFromConverseLog(text),
    generate: () => recordsFromGenerateLog(text),
    otel: () => recordsFromOtelSpans(text, options),
  };
  const collected = readers[format]();
  if (collected.records.length === 0) {
    throw new TraceError(
      `no model requests found in the log (${String(collected.skipped)} entries without usage); is --format ${format} the right format?`,
    );
  }
  const { sessions, rewrites } = sessionsFromUsage(collected.records, options);
  return {
    sessions,
    records: collected.records.length,
    skipped: collected.skipped,
    merged: collected.merged,
    rewrites,
  };
}
