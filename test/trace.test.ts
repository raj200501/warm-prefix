import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  expandPrompts,
  parseTrace,
  serializeTrace,
  timeline,
  TraceError,
  TRACE_SCHEMA,
  validateSession,
} from '../src/index.js';

const header = JSON.stringify({ type: 'session', schema: TRACE_SCHEMA, id: 's' });
const turn = (extra: Record<string, unknown>): string =>
  JSON.stringify({ type: 'turn', startMs: 0, endMs: 1, model: 'm', outputTokens: 1, ...extra });
const seg = (kind: string, tokens: unknown, hash: string) => ({ kind, tokens, hash });

describe('trace parsing', () => {
  it('round-trips a trace file through parse and serialize', () => {
    const text = readFileSync(
      new URL('./fixtures/reconcile-explicit.jsonl', import.meta.url),
      'utf8',
    );
    const sessions = parseTrace(text);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.turns).toHaveLength(8);
    expect(parseTrace(serializeTrace(sessions))).toEqual(sessions);
  });

  it('converts full segment lists into keep/append deltas', () => {
    const sys = seg('system', 10, 'a');
    const u1 = seg('user', 5, 'b');
    const u2 = seg('user', 7, 'c');
    const [s] = parseTrace(
      [
        header,
        turn({ segments: [sys, u1] }),
        turn({ segments: [sys, u1, u2] }),
        turn({ segments: [sys, u2] }),
      ].join('\n'),
    );
    expect(s!.turns.map((t) => [t.keep, t.append.map((x) => x.hash)])).toEqual([
      [0, ['a', 'b']],
      [2, ['c']],
      [1, ['c']],
    ]);
    expect(expandPrompts(s!.turns).map((p) => p.map((x) => x.hash).join(''))).toEqual([
      'ab',
      'abc',
      'ac',
    ]);
  });

  it('reads several sessions from one file and tolerates blank lines and CRLF', () => {
    const other = JSON.stringify({
      type: 'session',
      schema: TRACE_SCHEMA,
      id: 'child',
      parent: { session: 's', turn: 0, mode: 'fork' },
    });
    const sessions = parseTrace(
      [header, turn({ keep: 0, append: [] }), '', other, turn({ keep: 0, append: [] })].join(
        '\r\n',
      ),
    );
    expect(sessions.map((x) => x.id)).toEqual(['s', 'child']);
    expect(sessions[1]!.parent).toEqual({ session: 's', turn: 0, mode: 'fork' });
  });

  it.each([
    ['not json', 'line 2: not valid JSON'],
    ['[1,2]', 'line 2: expected a JSON object'],
    ['{"type":"nope"}', '"type" must be "session", "turn" or "ping"'],
    [turn({ keep: 0 }), 'needs either "segments" or "keep" and "append"'],
    [turn({ keep: 3, append: [] }), 'keep is 3 but the previous prompt has only 0 segments'],
    [turn({ keep: 0, append: [seg('system', -1, 'a')] }), 'tokens must be a non-negative integer'],
    [turn({ keep: 0, append: [seg('system', 1.5, 'a')] }), 'tokens must be a non-negative integer'],
    [
      turn({ keep: 0, append: [seg('system', '12', 'a')] }),
      'tokens must be a non-negative integer',
    ],
    [turn({ keep: 0, append: [seg('robot', 1, 'a')] }), 'kind must be one of'],
    [turn({ keep: 0, append: [seg('system', 1, '')] }), 'hash must be a non-empty string'],
    [turn({ keep: 0, append: [], startMs: 'now' }), 'startMs must be a finite number'],
    [turn({ keep: 0, append: [], model: '' }), 'model must be a non-empty string'],
    [
      turn({ keep: 0, append: [], outputTokens: undefined }),
      'outputTokens must be a non-negative integer',
    ],
    [turn({ keep: 0, append: [], minTier: 'high' }), 'minTier must be an integer'],
    [
      turn({ keep: 0, append: [], usage: { inputTokens: 1 } }),
      'usage.cacheWriteTokens must be a non-negative integer',
    ],
    [
      turn({ keep: 0, append: [], spawns: [{ childSession: 'c', mode: 'clone' }] }),
      'mode must be "fork" or "spec"',
    ],
  ])('rejects %s', (line, message) => {
    expect(() => parseTrace([header, line].join('\n'))).toThrowError(TraceError);
    expect(() => parseTrace([header, line].join('\n'))).toThrowError(message);
  });

  it('rejects files without a session header, wrong schemas and duplicate ids', () => {
    expect(() => parseTrace('')).toThrowError('trace holds no session header');
    expect(() => parseTrace(turn({ keep: 0, append: [] }))).toThrowError(
      'turn before any session header',
    );
    expect(() => parseTrace('{"type":"session","schema":"other/9","id":"s"}')).toThrowError(
      'session schema must be',
    );
    expect(() => parseTrace([header, header].join('\n'))).toThrowError('duplicate session id');
    expect(() => validateSession({ schema: TRACE_SCHEMA, id: 's' })).toThrowError(
      'session.turns must be an array',
    );
  });

  it('makes skewed clocks monotone and reports each adjustment', () => {
    const [s] = parseTrace(
      [
        header,
        turn({ keep: 0, append: [], startMs: 1000, endMs: 2000 }),
        turn({ keep: 0, append: [], startMs: 500, endMs: 400 }),
        turn({ keep: 0, append: [], startMs: 3000, endMs: 2500 }),
      ].join('\n'),
    );
    const tl = timeline(s!.turns);
    expect(Array.from(tl.start)).toEqual([1000, 1000, 3000]);
    expect(Array.from(tl.end)).toEqual([2000, 1000, 3000]);
    expect(tl.warnings).toHaveLength(3);
  });
});
