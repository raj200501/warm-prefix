/**
 * Keep-alive requests recorded in a trace: `ping` lines in the file, `Session.keepAlives` in
 * memory. A harness that sent them was billed for them and kept a cache alive with them, so
 * a replay that left them out would price a different session.
 */
import { describe, expect, it } from 'vitest';
import {
  loadProfile,
  optimalSchedule,
  parseTrace,
  recompact,
  regret,
  replay,
  reprice,
  serializeTrace,
  TraceError,
  TRACE_SCHEMA,
  validateSession,
  type Session,
} from '../src/index.js';
import { ledgerSummary, ledgerTable } from '../src/format.js';

const profile = loadProfile('generic-explicit');
const MIN = 60_000;

const header = JSON.stringify({ type: 'session', schema: TRACE_SCHEMA, id: 'away' });
const line = (o: Record<string, unknown>): string => JSON.stringify(o);

/** Two requests eight minutes apart on a 5-minute cache, with or without a ping in between. */
function away(pings: { atMs: number; model: string }[] = []): Session {
  const text = [
    header,
    line({
      type: 'turn',
      startMs: 0,
      endMs: 4_000,
      model: 'syn-large',
      keep: 0,
      append: [
        { kind: 'system', tokens: 3_000, hash: 'sys' },
        { kind: 'user', tokens: 1_000, hash: 'ask' },
      ],
      outputTokens: 200,
    }),
    ...pings.map((p) => line({ type: 'ping', ...p })),
    line({
      type: 'turn',
      startMs: 8 * MIN,
      endMs: 8 * MIN + 3_000,
      model: 'syn-large',
      keep: 2,
      append: [
        { kind: 'assistant', tokens: 200, hash: 'answer' },
        { kind: 'user', tokens: 800, hash: 'follow-up' },
      ],
      outputTokens: 100,
    }),
  ].join('\n');
  return parseTrace(text)[0]!;
}

describe('ping lines in a trace file', () => {
  it('attaches a ping to the turn it follows and writes it back in the same place', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    expect(s.keepAlives).toEqual([{ afterTurn: 0, atMs: 290_000, model: 'syn-large' }]);
    const text = serializeTrace([s]);
    expect(
      text
        .trimEnd()
        .split('\n')
        .map((l) => (JSON.parse(l) as { type: string }).type),
    ).toEqual(['session', 'turn', 'ping', 'turn']);
    expect(text).toContain('{"type":"ping","atMs":290000,"model":"syn-large"}');
    // The header carries no copy of them.
    expect(text.split('\n')[0]).not.toContain('keepAlives');
    expect(parseTrace(text)).toEqual([s]);
  });

  it('writes the pings of one gap in time order, whatever order they are held in', () => {
    const s = away();
    s.keepAlives = [
      { afterTurn: 1, atMs: 9 * MIN, model: 'syn-large' },
      { afterTurn: 0, atMs: 5 * MIN, model: 'syn-large' },
      { afterTurn: 0, atMs: 2 * MIN, model: 'syn-medium' },
    ];
    const back = parseTrace(serializeTrace([s]))[0]!;
    expect(back.keepAlives).toEqual([
      { afterTurn: 0, atMs: 2 * MIN, model: 'syn-medium' },
      { afterTurn: 0, atMs: 5 * MIN, model: 'syn-large' },
      { afterTurn: 1, atMs: 9 * MIN, model: 'syn-large' },
    ]);
  });

  it('a session without pings has no keepAlives field at all', () => {
    expect('keepAlives' in away()).toBe(false);
  });

  it.each([
    [[line({ type: 'ping', atMs: 1, model: 'm' })], 'line 1: ping before any session header'],
    [
      [header, line({ type: 'ping', atMs: 1, model: 'm' })],
      'line 2: a ping follows a turn, and this session has none yet',
    ],
    [
      [line({ type: 'session', schema: TRACE_SCHEMA, id: 's', keepAlives: [] })],
      'line 1: keep-alives are written as "ping" lines after the turn they follow',
    ],
  ])('rejects a misplaced ping: %#', (lines, message) => {
    expect(() => parseTrace(lines.join('\n'))).toThrow(new TraceError(message));
  });

  it.each([
    [{ model: 'syn-large' }, 'line 3.atMs must be a finite number'],
    [{ atMs: '5', model: 'syn-large' }, 'line 3.atMs must be a finite number'],
    [{ atMs: null, model: 'syn-large' }, 'line 3.atMs must be a finite number'],
    [{ atMs: 5 }, 'line 3.model must be a non-empty string'],
    [{ atMs: 5, model: '' }, 'line 3.model must be a non-empty string'],
    [{ atMs: 5, model: 7 }, 'line 3.model must be a non-empty string'],
  ])('rejects a malformed ping: %j', (ping, message) => {
    const s = serializeTrace([away()]).trimEnd().split('\n');
    const text = [s[0], s[1], line({ type: 'ping', ...ping }), s[2]].join('\n');
    expect(() => parseTrace(text)).toThrow(new TraceError(message));
  });

  it('validates keep-alives of a session built in memory', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    expect(validateSession(s)).toEqual(s);
    expect(() => validateSession({ ...s, keepAlives: {} })).toThrow(
      'session.keepAlives must be an array',
    );
    expect(() => validateSession({ ...s, keepAlives: [{ atMs: 1, model: 'syn-large' }] })).toThrow(
      'session "away" keepAlives[0].afterTurn must be the index of the turn it follows',
    );
    expect(() =>
      validateSession({ ...s, keepAlives: [{ afterTurn: 2, atMs: 1, model: 'syn-large' }] }),
    ).toThrow('session "away" keepAlives[0].afterTurn is 2 but the session has 2 turn(s)');
    expect(() =>
      validateSession({ ...s, keepAlives: [{ afterTurn: 0.5, atMs: 1, model: 'syn-large' }] }),
    ).toThrow('afterTurn must be the index of the turn it follows');
    expect(() =>
      serializeTrace([{ ...s, keepAlives: [{ afterTurn: 5, atMs: 1, model: 'syn-large' }] }]),
    ).toThrow('session "away": a keep-alive follows turn 5 but the session has 2 turn(s)');
  });
});

describe('showing recorded pings', () => {
  it('lists a ping under the turn it follows and counts it in the running total', () => {
    const ledger = replay(away([{ atMs: 290_000, model: 'syn-large' }]), profile);
    expect(ledgerTable(ledger).split('\n')).toEqual([
      'turn  model           prompt  fresh  write   read  out       cost  cumulative  ttl left',
      '----  --------------  ------  -----  -----  -----  ---  ---------  ----------  --------',
      '   0  syn-large        4,000      0  4,000      0  200  $0.030000     $0.0300  5.0m',
      '      ping syn-large' + ' '.repeat(24) + '4,000    1  $0.002025     $0.0320',
      '   1  syn-large        5,000      0  1,000  4,000  100  $0.010750     $0.0428  5.0m',
    ]);
    expect(ledgerSummary(ledger)).toContain('+ keep-alive $0.0020 (1 pings)');
  });

  it('keeps number columns right-aligned when a long session is shortened', () => {
    const turns = Array.from({ length: 50 }, (_, i) => ({
      startMs: i * 1_000,
      endMs: i * 1_000 + 500,
      model: 'syn-large',
      keep: i === 0 ? 0 : i + 1,
      append:
        i === 0
          ? [
              { kind: 'system' as const, tokens: 2_000, hash: 'sys' },
              { kind: 'user' as const, tokens: 10, hash: 'u0' },
            ]
          : [{ kind: 'user' as const, tokens: 10, hash: `u${String(i)}` }],
      outputTokens: 5,
    }));
    const lines = ledgerTable(replay({ schema: TRACE_SCHEMA, id: 'long', turns }, profile)).split(
      '\n',
    );
    expect(lines).toHaveLength(2 + 40 + 1);
    expect(lines[2]).toContain('   0  syn-large   2,010      0  2,010      0    5  ');
    expect(lines[22]).toBe(' ...');
    expect(lines[23]).toContain('  30  syn-large   2,310      0     10  2,300    5  ');
  });
});

describe('pricing recorded pings', () => {
  // syn-large: write $6.25, read $0.50, output $25.00 per million tokens; lifetime 5 minutes.
  const WRITE = 6_250_000;
  const READ = 500_000;
  const OUT = 25_000_000;

  it('without a ping the second request finds the cache expired and writes everything again', () => {
    const ledger = replay(away(), profile);
    expect(ledger.turns.map((t) => [t.cacheReadTokens, t.cacheWriteTokens])).toEqual([
      [0, 4_000],
      [0, 5_000],
    ]);
    expect(ledger.keepAlives).toEqual([]);
    // $0.030000 + $0.033750
    expect(ledger.totals.total).toBe(4_000 * WRITE + 200 * OUT + 5_000 * WRITE + 100 * OUT);
    expect(ledger.totals.total).toBe(63_750_000_000);
  });

  it('a recorded ping is billed and keeps the cache alive for the next request', () => {
    const ledger = replay(away([{ atMs: 290_000, model: 'syn-large' }]), profile);
    expect(ledger.keepAlives).toEqual([
      {
        afterTurn: 0,
        model: 'syn-large',
        atMs: 290_000,
        cacheReadTokens: 4_000,
        outputTokens: 1,
        total: 4_000 * READ + OUT, // $0.002025
        expiresAtMs: 290_000 + 5 * MIN, // the lifetime starts again at the ping
      },
    ]);
    expect(ledger.turns.map((t) => [t.cacheReadTokens, t.cacheWriteTokens])).toEqual([
      [0, 4_000],
      [4_000, 1_000],
    ]);
    expect(ledger.totals.keepAlive).toBe(2_025_000_000);
    // $0.030000 for the first request, $0.002025 for the ping, $0.010750 for the second.
    expect(ledger.totals.total).toBe(42_775_000_000);
    expect(ledger.assumptions.join('\n')).toContain('The trace records 1 keep-alive request(s).');
  });

  it('prices a recorded ping exactly like the same ping passed as an assumption', () => {
    const ping = { afterTurn: 0, atMs: 290_000, model: 'syn-large' };
    const recorded = replay(away([ping]), profile);
    const assumed = replay(away(), profile, { keepAlives: [ping] });
    expect(recorded.turns).toEqual(assumed.turns);
    expect(recorded.keepAlives).toEqual(assumed.keepAlives);
    expect(recorded.totals).toEqual(assumed.totals);
    // Both kinds add up: a recorded one and one more from the caller.
    const both = replay(away([ping]), profile, {
      keepAlives: [{ afterTurn: 1, atMs: 12 * MIN, model: 'syn-large' }],
    });
    expect(both.keepAlives.map((k) => [k.afterTurn, k.cacheReadTokens])).toEqual([
      [0, 4_000],
      [1, 5_000],
    ]);
  });

  it('a ping that comes too late finds nothing alive and costs nothing', () => {
    const ledger = replay(away([{ atMs: 300_000, model: 'syn-large' }]), profile);
    expect(ledger.keepAlives[0]).toMatchObject({ cacheReadTokens: 0, outputTokens: 0, total: 0 });
    expect(ledger.totals.total).toBe(63_750_000_000);
  });

  it('ignores, with a warning, a ping whose time is outside the gap it was written in', () => {
    const ledger = replay(away([{ atMs: 9 * MIN, model: 'syn-large' }]), profile);
    expect(ledger.keepAlives).toEqual([]);
    expect(ledger.warnings).toEqual([
      'keep-alive after turn 0 at 540000 ms is outside its gap; ignored',
    ]);
    expect(ledger.totals.total).toBe(63_750_000_000);
  });

  it('reprice with the recorded models gives the recorded bill', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    const same = reprice(s, ['syn-large', 'syn-large'], profile);
    expect(same.totals).toEqual(replay(s, profile).totals);
  });

  it('under another assignment the ping reaches a model with nothing cached and is free', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    const moved = reprice(s, ['syn-medium', 'syn-medium'], profile);
    expect(moved.keepAlives).toEqual([
      {
        afterTurn: 0,
        model: 'syn-large',
        atMs: 290_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        total: 0,
        expiresAtMs: 290_000,
      },
    ]);
    expect(moved.totals.keepAlive).toBe(0);
    // One fifth of the bill without a ping: the medium model costs one fifth per token.
    expect(moved.totals.total).toBe(63_750_000_000 / 5);
  });

  it('a ping can be sent to a model the session is not on, and keeps that cache alive', () => {
    // Turn 0 on the large model, turn 1 (4 minutes later) on the medium one, turn 2 back on
    // the large model 8 minutes after turn 0. A ping at 4m50s keeps the large model's entry.
    const turn = (
      startMs: number,
      model: string,
      keep: number,
      append: unknown[],
    ): Record<string, unknown> => ({
      type: 'turn',
      startMs,
      endMs: startMs + 1_000,
      model,
      keep,
      append,
      outputTokens: 100,
    });
    const lines = (ping: boolean): string =>
      [
        header,
        line(turn(0, 'syn-large', 0, [{ kind: 'system', tokens: 4_000, hash: 'sys' }])),
        line(turn(4 * MIN, 'syn-medium', 1, [{ kind: 'user', tokens: 500, hash: 'u1' }])),
        ...(ping ? [line({ type: 'ping', atMs: 290_000, model: 'syn-large' })] : []),
        line(turn(8 * MIN, 'syn-large', 2, [{ kind: 'user', tokens: 500, hash: 'u2' }])),
      ].join('\n');
    const cold = replay(parseTrace(lines(false))[0]!, profile);
    const warm = replay(parseTrace(lines(true))[0]!, profile);
    expect(cold.turns[2]).toMatchObject({ cacheReadTokens: 0, cacheWriteTokens: 5_000 });
    expect(warm.turns[2]).toMatchObject({ cacheReadTokens: 4_000, cacheWriteTokens: 1_000 });
    expect(warm.keepAlives[0]).toMatchObject({ afterTurn: 1, cacheReadTokens: 4_000 });
    expect(cold.totals.total - warm.totals.total).toBe(
      4_000 * (WRITE - READ) - (4_000 * READ + OUT),
    );
  });

  it('the hindsight optimum and the policies run without the recorded pings', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    const best = optimalSchedule(s, profile);
    expect(best.ledger.keepAlives).toEqual([]);
    expect(best.assignment).toEqual(['syn-small', 'syn-small']);
    expect(best.ledger.assumptions.join('\n')).toContain(
      'The hindsight optimum and the policies run without them.',
    );
    const r = regret(s, { kind: 'always-frontier' }, profile);
    expect(r.cost).toBe(63_750_000_000);
    expect(r.optimal).toBe(best.total);
  });

  it('recompact drops recorded pings, whose positions it would invalidate', () => {
    const s = away([{ atMs: 290_000, model: 'syn-large' }]);
    const out = recompact(s, { thresholdTokens: 0 });
    expect('keepAlives' in out).toBe(false);
    expect(s.keepAlives).toHaveLength(1); // the input is not modified
  });
});
