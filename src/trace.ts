/**
 * Trace files: JSONL parsing, validation, normalisation and serialisation.
 * The format is documented in docs/TRACE.md.
 */
import { TraceError } from './prefix.js';
import {
  TRACE_SCHEMA,
  type Compaction,
  type Segment,
  type SegmentKind,
  type Session,
  type Spawn,
  type Turn,
  type Usage,
} from './types.js';

const KINDS: readonly SegmentKind[] = [
  'system',
  'tools',
  'history',
  'assistant',
  'user',
  'tool_result',
  'summary',
  'other',
];

function isObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function count(x: unknown, where: string): number {
  if (typeof x !== 'number' || !Number.isSafeInteger(x) || x < 0) {
    throw new TraceError(`${where} must be a non-negative integer, got ${JSON.stringify(x)}`);
  }
  return x;
}

function time(x: unknown, where: string): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) {
    throw new TraceError(
      `${where} must be a finite number of milliseconds, got ${JSON.stringify(x)}`,
    );
  }
  return Math.round(x);
}

function segment(x: unknown, where: string): Segment {
  if (!isObject(x)) throw new TraceError(`${where} must be an object`);
  const kind = x['kind'];
  if (typeof kind !== 'string' || !KINDS.includes(kind as SegmentKind)) {
    throw new TraceError(`${where}.kind must be one of ${KINDS.join(', ')}`);
  }
  if (typeof x['hash'] !== 'string' || x['hash'] === '') {
    throw new TraceError(`${where}.hash must be a non-empty string`);
  }
  return {
    kind: kind as SegmentKind,
    tokens: count(x['tokens'], `${where}.tokens`),
    hash: x['hash'],
  };
}

function usage(x: unknown, where: string): Usage {
  if (!isObject(x)) throw new TraceError(`${where} must be an object`);
  return {
    inputTokens: count(x['inputTokens'], `${where}.inputTokens`),
    cacheWriteTokens: count(x['cacheWriteTokens'], `${where}.cacheWriteTokens`),
    cacheReadTokens: count(x['cacheReadTokens'], `${where}.cacheReadTokens`),
    outputTokens: count(x['outputTokens'], `${where}.outputTokens`),
  };
}

/**
 * Validates one turn object. `previous` is the full prompt of the preceding turn and is updated
 * in place to this turn's prompt, which is how a `segments` list is converted to keep/append.
 */
export function validateTurn(raw: unknown, previous: Segment[], where: string): Turn {
  if (!isObject(raw)) throw new TraceError(`${where} must be an object`);
  if (typeof raw['model'] !== 'string' || raw['model'] === '') {
    throw new TraceError(`${where}.model must be a non-empty string`);
  }
  let keep: number;
  let append: Segment[];
  if (raw['segments'] !== undefined) {
    if (!Array.isArray(raw['segments'])) throw new TraceError(`${where}.segments must be an array`);
    const full = raw['segments'].map((s, i) => segment(s, `${where}.segments[${String(i)}]`));
    keep = 0;
    while (
      keep < full.length &&
      keep < previous.length &&
      full[keep]!.hash === previous[keep]!.hash &&
      full[keep]!.kind === previous[keep]!.kind &&
      full[keep]!.tokens === previous[keep]!.tokens
    ) {
      keep++;
    }
    append = full.slice(keep);
  } else {
    keep = count(raw['keep'] ?? 0, `${where}.keep`);
    if (!Array.isArray(raw['append'])) {
      throw new TraceError(`${where} needs either "segments" or "keep" and "append"`);
    }
    append = raw['append'].map((s, i) => segment(s, `${where}.append[${String(i)}]`));
  }
  if (keep > previous.length) {
    throw new TraceError(
      `${where}.keep is ${String(keep)} but the previous prompt has only ${String(previous.length)} segments`,
    );
  }
  previous.length = keep;
  previous.push(...append);

  const turn: Turn = {
    startMs: time(raw['startMs'], `${where}.startMs`),
    endMs: time(raw['endMs'], `${where}.endMs`),
    model: raw['model'],
    keep,
    append,
    outputTokens: count(raw['outputTokens'], `${where}.outputTokens`),
  };
  if (raw['toolWaitMs'] !== undefined)
    turn.toolWaitMs = count(raw['toolWaitMs'], `${where}.toolWaitMs`);
  if (raw['minTier'] !== undefined) {
    if (typeof raw['minTier'] !== 'number' || !Number.isSafeInteger(raw['minTier'])) {
      throw new TraceError(`${where}.minTier must be an integer`);
    }
    turn.minTier = raw['minTier'];
  }
  if (raw['lifetime'] !== undefined) {
    if (typeof raw['lifetime'] !== 'string')
      throw new TraceError(`${where}.lifetime must be a string`);
    turn.lifetime = raw['lifetime'];
  }
  if (raw['compaction'] !== undefined) {
    const c = raw['compaction'];
    if (!isObject(c)) throw new TraceError(`${where}.compaction must be an object`);
    const compaction: Compaction = {
      droppedTokens: count(c['droppedTokens'], `${where}.compaction.droppedTokens`),
      summaryTokens: count(c['summaryTokens'], `${where}.compaction.summaryTokens`),
    };
    turn.compaction = compaction;
  }
  if (raw['summarizer'] !== undefined) {
    if (typeof raw['summarizer'] !== 'boolean') {
      throw new TraceError(`${where}.summarizer must be a boolean`);
    }
    if (raw['summarizer']) turn.summarizer = true;
  }
  if (raw['spawns'] !== undefined) {
    if (!Array.isArray(raw['spawns'])) throw new TraceError(`${where}.spawns must be an array`);
    turn.spawns = raw['spawns'].map((s, i): Spawn => {
      const w = `${where}.spawns[${String(i)}]`;
      if (!isObject(s) || typeof s['childSession'] !== 'string') {
        throw new TraceError(`${w}.childSession must be a string`);
      }
      if (s['mode'] !== 'fork' && s['mode'] !== 'spec') {
        throw new TraceError(`${w}.mode must be "fork" or "spec"`);
      }
      return { childSession: s['childSession'], mode: s['mode'] };
    });
  }
  if (raw['usage'] !== undefined) turn.usage = usage(raw['usage'], `${where}.usage`);
  return turn;
}

/** Validates an in-memory session object, for callers that build traces without JSONL. */
export function validateSession(raw: unknown): Session {
  if (!isObject(raw)) throw new TraceError('session must be an object');
  if (raw['schema'] !== TRACE_SCHEMA) {
    throw new TraceError(
      `session schema must be "${TRACE_SCHEMA}", got ${JSON.stringify(raw['schema'])}`,
    );
  }
  if (typeof raw['id'] !== 'string' || raw['id'] === '') {
    throw new TraceError('session.id must be a non-empty string');
  }
  if (!Array.isArray(raw['turns'])) throw new TraceError('session.turns must be an array');
  const session: Session = { schema: TRACE_SCHEMA, id: raw['id'], turns: [] };
  const parent = raw['parent'];
  if (parent !== undefined) {
    if (
      !isObject(parent) ||
      typeof parent['session'] !== 'string' ||
      (parent['mode'] !== 'fork' && parent['mode'] !== 'spec')
    ) {
      throw new TraceError('session.parent must be { session, turn, mode: "fork" | "spec" }');
    }
    session.parent = {
      session: parent['session'],
      turn: count(parent['turn'], 'session.parent.turn'),
      mode: parent['mode'],
    };
  }
  if (isObject(raw['meta'])) session.meta = raw['meta'];
  const previous: Segment[] = [];
  raw['turns'].forEach((t, i) => {
    session.turns.push(validateTurn(t, previous, `session "${session.id}" turn ${String(i)}`));
  });
  const pings = raw['keepAlives'];
  if (pings !== undefined) {
    if (!Array.isArray(pings)) throw new TraceError('session.keepAlives must be an array');
    session.keepAlives = pings.map((k, i) => {
      const where = `session "${session.id}" keepAlives[${String(i)}]`;
      const ping = validateKeepAlive(k, where);
      if (!isObject(k) || !Number.isInteger(k['afterTurn'])) {
        throw new TraceError(`${where}.afterTurn must be the index of the turn it follows`);
      }
      const afterTurn = k['afterTurn'] as number;
      if (afterTurn < 0 || afterTurn >= session.turns.length) {
        throw new TraceError(
          `${where}.afterTurn is ${String(afterTurn)} but the session has ${String(session.turns.length)} turn(s)`,
        );
      }
      return { afterTurn, ...ping };
    });
  }
  return session;
}

/** Checks the fields a keep-alive carries in both forms: when it was sent and to which model. */
function validateKeepAlive(raw: unknown, where: string): { atMs: number; model: string } {
  if (!isObject(raw)) throw new TraceError(`${where} must be an object`);
  const atMs = raw['atMs'];
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) {
    throw new TraceError(`${where}.atMs must be a finite number`);
  }
  const model = raw['model'];
  if (typeof model !== 'string' || model === '') {
    throw new TraceError(`${where}.model must be a non-empty string`);
  }
  return { atMs, model };
}

/** Removes a leading UTF-8 byte order mark, which JSON.parse rejects. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Parses a JSONL trace file holding one or more sessions. Throws TraceError with a line number. */
export function parseTrace(text: string): Session[] {
  const sessions: Session[] = [];
  let current: Session | undefined;
  let previous: Segment[] = [];
  // Editors and some log shippers put a byte order mark in front of the first line.
  const lines = stripBom(text).split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (line.trim() === '') return;
    const where = `line ${String(idx + 1)}`;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch (err) {
      throw new TraceError(`${where}: not valid JSON (${(err as Error).message})`);
    }
    if (!isObject(raw)) throw new TraceError(`${where}: expected a JSON object`);
    if (raw['type'] === 'session') {
      if (raw['keepAlives'] !== undefined) {
        throw new TraceError(
          `${where}: keep-alives are written as "ping" lines after the turn they follow`,
        );
      }
      current = validateSession({ ...raw, turns: [] });
      previous = [];
      if (sessions.some((s) => s.id === current!.id)) {
        throw new TraceError(`${where}: duplicate session id "${current.id}"`);
      }
      sessions.push(current);
    } else if (raw['type'] === 'turn') {
      if (!current) throw new TraceError(`${where}: turn before any session header`);
      current.turns.push(validateTurn(raw, previous, where));
    } else if (raw['type'] === 'ping') {
      if (!current) throw new TraceError(`${where}: ping before any session header`);
      if (current.turns.length === 0) {
        throw new TraceError(`${where}: a ping follows a turn, and this session has none yet`);
      }
      (current.keepAlives ??= []).push({
        afterTurn: current.turns.length - 1,
        ...validateKeepAlive(raw, where),
      });
    } else {
      throw new TraceError(`${where}: "type" must be "session", "turn" or "ping"`);
    }
  });
  if (sessions.length === 0) throw new TraceError('trace holds no session header');
  return sessions;
}

/** Writes sessions as JSON Lines: a header, then every turn followed by the pings sent after it. */
export function serializeTrace(sessions: readonly Session[]): string {
  const lines: string[] = [];
  for (const s of sessions) {
    const { turns, keepAlives, ...header } = s;
    lines.push(JSON.stringify({ type: 'session', ...header }));
    const pings = [...(keepAlives ?? [])].sort(
      (x, y) => x.afterTurn - y.afterTurn || x.atMs - y.atMs,
    );
    for (const k of pings) {
      if (!Number.isInteger(k.afterTurn) || k.afterTurn < 0 || k.afterTurn >= turns.length) {
        throw new TraceError(
          `session "${s.id}": a keep-alive follows turn ${String(k.afterTurn)} but the session has ${String(turns.length)} turn(s)`,
        );
      }
    }
    let p = 0;
    turns.forEach((t, i) => {
      lines.push(JSON.stringify({ type: 'turn', ...t }));
      while (p < pings.length && pings[p]!.afterTurn === i) {
        const k = pings[p++]!;
        lines.push(JSON.stringify({ type: 'ping', atMs: k.atMs, model: k.model }));
      }
    });
  }
  return lines.join('\n') + '\n';
}

export interface Timeline {
  start: Float64Array;
  end: Float64Array;
  warnings: string[];
}

/**
 * Effective request times. Recorded clocks can run backwards (skew between hosts, reordered
 * log lines); cache expiry needs a monotone clock, so a start earlier than the previous start
 * is moved up to it and an end earlier than its start is moved up to the start. Every
 * adjustment is reported.
 */
export function timeline(turns: readonly Turn[]): Timeline {
  const start = new Float64Array(turns.length);
  const end = new Float64Array(turns.length);
  const warnings: string[] = [];
  let prev = -Infinity;
  turns.forEach((t, i) => {
    let s = t.startMs;
    if (s < prev) {
      warnings.push(
        `turn ${String(i)}: startMs ${String(t.startMs)} is before the previous turn's start ${String(prev)}; using ${String(prev)}`,
      );
      s = prev;
    }
    let e = t.endMs;
    if (e < s) {
      warnings.push(
        `turn ${String(i)}: endMs ${String(t.endMs)} is before its start; using ${String(s)}`,
      );
      e = s;
    }
    start[i] = s;
    end[i] = e;
    prev = s;
  });
  return { start, end, warnings };
}

/** Full prompt of every turn, reconstructed from the delta encoding. O(total segments). */
export function expandPrompts(turns: readonly Turn[]): Segment[][] {
  const out: Segment[][] = [];
  let cur: Segment[] = [];
  for (const t of turns) {
    cur = cur.slice(0, t.keep).concat(t.append);
    out.push(cur);
  }
  return out;
}
