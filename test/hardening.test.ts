/**
 * Hardening: inputs that real logs produce and that a cost tool must not mis-price silently.
 * Malformed traces, clocks that run backwards, empty segments, very long sessions, model names
 * the profile does not know, and money that must stay exact.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  expandPrompts,
  InfeasibleError,
  loadProfile,
  optimalSchedule,
  parseTrace,
  ProfileError,
  reconcile,
  regret,
  replay,
  reprice,
  SCENARIOS,
  serializeTrace,
  synthesize,
  timeline,
  TraceError,
  TRACE_SCHEMA,
  validateProfile,
  validateSession,
} from '../src/index.js';
import type { Ledger, Profile, Segment, Session, Turn } from '../src/index.js';
import { arbInstance } from './arbitraries.js';

const explicit = loadProfile('generic-explicit');
const automatic = loadProfile('generic-automatic');

const header = JSON.stringify({ type: 'session', schema: TRACE_SCHEMA, id: 's' });
const line = (extra: Record<string, unknown>): string =>
  JSON.stringify({
    type: 'turn',
    startMs: 0,
    endMs: 1,
    model: 'syn-large',
    outputTokens: 1,
    keep: 0,
    append: [],
    ...extra,
  });
const seg = (kind: Segment['kind'], tokens: number, hash: string): Segment => ({
  kind,
  tokens,
  hash,
});

/** A session from compact turn descriptions: [startMs, keep, appended segments, output, model]. */
function session(
  rows: readonly [number, number, Segment[], number, string?][],
  extra: (t: Turn, i: number) => void = () => undefined,
): Session {
  const turns = rows.map(([startMs, keep, append, outputTokens, model], i) => {
    const t: Turn = {
      startMs,
      endMs: startMs + 1000,
      model: model ?? 'syn-large',
      keep,
      append,
      outputTokens,
    };
    extra(t, i);
    return t;
  });
  return { schema: TRACE_SCHEMA, id: 'h', turns };
}

/** The ledger's numbers recomputed with BigInt from its own token counts and the price sheet. */
function bigTotal(ledger: Ledger, profile: Profile): bigint {
  let total = 0n;
  for (const c of ledger.turns) {
    const m = profile.models.find((x) => x.id === c.model)!;
    total +=
      BigInt(c.freshTokens) * BigInt(m.input) +
      BigInt(c.cacheWriteTokens) * BigInt(m.cacheWrite[c.lifetime]!) +
      BigInt(c.cacheReadTokens) * BigInt(m.cacheRead) +
      BigInt(c.outputTokens) * BigInt(m.output) +
      BigInt(c.penaltyCost);
  }
  for (const k of ledger.keepAlives) total += BigInt(k.total);
  return total;
}

describe('malformed traces', () => {
  it.each([
    ['{"type":"turn"', 'line 2: not valid JSON'],
    ['null', 'line 2: expected a JSON object'],
    ['"turn"', 'line 2: expected a JSON object'],
    ['{}', '"type" must be "session", "turn" or "ping"'],
    [line({ append: 'none' }), 'needs either "segments" or "keep" and "append"'],
    [line({ append: [null] }), 'append[0] must be an object'],
    [line({ append: [{ kind: 'user', tokens: 5 }] }), 'append[0].hash must be a non-empty string'],
    [line({ append: [seg('user', 2 ** 53, 'a')] }), 'tokens must be a non-negative integer'],
    [line({ keep: -1 }), 'keep must be a non-negative integer'],
    [line({ keep: 0.5 }), 'keep must be a non-negative integer'],
    [line({ segments: {} }), 'segments must be an array'],
    [line({ startMs: null }), 'startMs must be a finite number'],
    [line({ endMs: '5' }), 'endMs must be a finite number'],
    [line({ outputTokens: -3 }), 'outputTokens must be a non-negative integer, got -3'],
    [line({ outputTokens: 1e30 }), 'outputTokens must be a non-negative integer'],
    [line({ model: 7 }), 'model must be a non-empty string'],
    [line({ lifetime: 5 }), 'lifetime must be a string'],
    [line({ toolWaitMs: -1 }), 'toolWaitMs must be a non-negative integer'],
    [line({ compaction: [] }), 'compaction must be an object'],
    [line({ compaction: { droppedTokens: 1 } }), 'compaction.summaryTokens must be'],
    [line({ summarizer: 'yes' }), 'summarizer must be a boolean'],
    [line({ spawns: {} }), 'spawns must be an array'],
    [line({ spawns: [{ mode: 'fork' }] }), 'childSession must be a string'],
    [line({ usage: 'none' }), 'usage must be an object'],
    [
      line({ usage: { inputTokens: 1, cacheWriteTokens: 0, cacheReadTokens: 0 } }),
      'usage.outputTokens',
    ],
  ])('rejects %s with the line and the field', (bad, message) => {
    const text = [header, bad].join('\n');
    expect(() => parseTrace(text)).toThrowError(TraceError);
    expect(() => parseTrace(text)).toThrowError(message);
    expect(() => parseTrace(text)).toThrowError(/line 2/);
  });

  it('rejects one block that changes size, wherever it reappears', () => {
    const text = [
      header,
      line({ append: [seg('system', 100, 'sys'), seg('user', 5, 'u')] }),
      line({ keep: 0, append: [seg('system', 101, 'sys')] }),
    ].join('\n');
    expect(() => replay(parseTrace(text)[0]!, explicit)).toThrowError(TraceError);
    expect(() => replay(parseTrace(text)[0]!, explicit)).toThrowError(
      /turn 1: segment hash "sys" appears with 101 tokens but was 100 before/,
    );
  });

  it('reads a file that starts with a byte order mark', () => {
    const text = `\uFEFF${[header, line({ append: [seg('user', 5, 'u')] })].join('\n')}`;
    expect(parseTrace(text)[0]!.turns).toHaveLength(1);
  });

  it('prices a session without turns as zero and an empty prompt as its output', () => {
    const empty: Session = { schema: TRACE_SCHEMA, id: 'empty', turns: [] };
    const ledger = replay(empty, explicit);
    expect(ledger.turns).toEqual([]);
    expect(ledger.totals.total).toBe(0);
    expect(optimalSchedule(empty, explicit).total).toBe(0);
    expect(regret(empty, { kind: 'cache-blind' }, explicit).regret).toBe(0);

    const blank = session([
      [0, 0, [], 40],
      [5000, 0, [], 0],
    ]);
    const priced = replay(blank, explicit);
    expect(priced.turns.map((c) => [c.promptTokens, c.total])).toEqual([
      [0, 40 * 25_000_000],
      [0, 0],
    ]);
  });

  it('rejects in-memory sessions that are not plain trace data', () => {
    expect(() => validateSession(null)).toThrowError(TraceError);
    expect(() => validateSession({ schema: TRACE_SCHEMA, id: '', turns: [] })).toThrowError(
      /id must be a non-empty string/,
    );
    expect(() =>
      validateSession({ schema: TRACE_SCHEMA, id: 's', turns: [{ model: 'm' }] }),
    ).toThrowError(/session "s" turn 0 needs either "segments" or "keep" and "append"/);
    expect(() =>
      validateSession({ schema: TRACE_SCHEMA, id: 's', parent: { session: 'p' }, turns: [] }),
    ).toThrowError(/parent/);
  });

  it('property: a damaged trace either parses or fails with a TraceError, and what parses prices or fails with a documented error', () => {
    const damage = fc.record({
      kind: fc.constantFrom('delete', 'insert', 'truncate', 'swap', 'duplicate', 'retype'),
      at: fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
      at2: fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
      text: fc.constantFrom('"', '{', '}', '[', ']', ',', ':', '-', '1e999', 'null', '\\', '\n'),
    });
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 6, maxModels: 3, mixedLifetimes: true }),
        fc.array(damage, { minLength: 1, maxLength: 3 }),
        ({ profile, session: s }, damages) => {
          let text = serializeTrace([s]);
          for (const d of damages) {
            const i = Math.floor(d.at * text.length);
            const lines = text.split('\n');
            const a = Math.floor(d.at * lines.length);
            const b = Math.floor(d.at2 * lines.length);
            if (d.kind === 'delete') text = text.slice(0, i) + text.slice(i + 1);
            else if (d.kind === 'insert') text = text.slice(0, i) + d.text + text.slice(i);
            else if (d.kind === 'truncate') text = text.slice(0, i);
            else if (d.kind === 'swap') {
              [lines[a], lines[b]] = [lines[b]!, lines[a]!];
              text = lines.join('\n');
            } else if (d.kind === 'duplicate') {
              lines.splice(a, 0, lines[b]!);
              text = lines.join('\n');
            } else {
              // Replace the first number after position i with another JSON value.
              text = text.slice(0, i) + text.slice(i).replace(/\d+/, d.text);
            }
          }
          let parsed: Session[];
          try {
            parsed = parseTrace(text);
          } catch (err) {
            expect(err).toBeInstanceOf(TraceError);
            return;
          }
          for (const one of parsed) {
            try {
              const ledger = replay(one, profile);
              expect(Number.isSafeInteger(ledger.totals.total)).toBe(true);
              expect(ledger.totals.total).toBeGreaterThanOrEqual(0);
            } catch (err) {
              const documented =
                err instanceof TraceError ||
                err instanceof ProfileError ||
                err instanceof InfeasibleError ||
                err instanceof RangeError;
              if (!documented) throw err;
            }
          }
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe('clock skew and out-of-order timestamps', () => {
  const base = (starts: readonly number[], ends?: readonly number[]): Session => {
    const s = session(
      starts.map((startMs, i) => [
        startMs,
        i === 0 ? 0 : 1 + i,
        i === 0
          ? [seg('system', 3000, 'sys'), seg('user', 400, 'u0')]
          : [seg('tool_result', 600, `r${String(i)}`)],
        50,
      ]),
    );
    if (ends) s.turns.forEach((t, i) => (t.endMs = ends[i]!));
    return s;
  };

  it('prices a backwards clock as if each request started when the previous one did', () => {
    const skewed = base([100_000, 40_000, 130_000, 90_000, 500_000]);
    const clamped = base([100_000, 100_000, 130_000, 130_000, 500_000]);
    const a = replay(skewed, explicit);
    const b = replay(clamped, explicit);
    // Each of the two turns is reported twice: its start was moved, which left its end behind.
    expect(a.warnings).toHaveLength(4);
    expect(a.warnings[0]).toMatch(
      /turn 1: startMs 40000 is before the previous turn's start 100000/,
    );
    expect(a.warnings[1]).toMatch(/turn 1: endMs 41000 is before its start/);
    expect(b.warnings).toEqual([]);
    expect(a.turns.map((c) => [c.cacheReadTokens, c.cacheWriteTokens, c.total])).toEqual(
      b.turns.map((c) => [c.cacheReadTokens, c.cacheWriteTokens, c.total]),
    );
    // The last gap is 370 s, past the 5-minute lifetime: everything is written again.
    expect(a.turns[4]!.cacheReadTokens).toBe(0);
  });

  it('treats an entry as live strictly before its expiry and dead at it', () => {
    const at = (gap: number) => replay(base([0, gap]), explicit).turns[1]!.cacheReadTokens;
    expect(at(299_999)).toBe(3400);
    expect(at(300_000)).toBe(0);
    expect(at(0)).toBe(3400);
  });

  it('is unaffected by the epoch: negative, fractional and very large timestamps', () => {
    const offsets = [0, -86_400_000, 1_793_696_400_000, 8e15];
    const totals = offsets.map(
      (o) => replay(base([o, o + 60_000, o + 290_000, o + 900_000]), explicit).totals.total,
    );
    expect(new Set(totals).size).toBe(1);
    const fractional = parseTrace(
      [
        header,
        line({ startMs: 0.4, endMs: 10.6, append: [seg('system', 3000, 'sys')] }),
        line({ startMs: 299_999.6, endMs: 300_001, keep: 1, append: [seg('user', 10, 'u')] }),
      ].join('\n'),
    )[0]!;
    // 299,999.6 rounds to 300,000 ms after the first start: the entry has just expired.
    expect(fractional.turns.map((t) => t.startMs)).toEqual([0, 300_000]);
    expect(replay(fractional, explicit).turns[1]!.cacheReadTokens).toBe(0);
  });

  it('with lifetimes counted from the end of a request, uses the corrected end', () => {
    const endAnchored: Profile = validateProfile({
      ...structuredClone(explicit),
      id: 'end-anchored',
      cache: { ...explicit.cache, ttlAnchor: 'end' },
    });
    // The first request ends 200 s after it starts, so its entries live until 500 s.
    const s = base([0, 450_000], [200_000, 451_000]);
    expect(replay(s, endAnchored).turns[1]!.cacheReadTokens).toBe(3400);
    expect(replay(s, explicit).turns[1]!.cacheReadTokens).toBe(0);
    // An end before the start is moved up to the start and reported.
    const broken = base([100_000, 350_000], [50_000, 351_000]);
    const ledger = replay(broken, endAnchored);
    expect(ledger.warnings).toHaveLength(1);
    expect(ledger.warnings[0]).toMatch(/turn 0: endMs 50000 is before its start/);
    expect(ledger.turns[1]!.cacheReadTokens).toBe(3400);
  });

  it('property: any timestamps give the ledger of the clamped clock, with one warning per fix', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            start: fc.integer({ min: -2_000_000, max: 2_000_000 }),
            length: fc.integer({ min: -500_000, max: 500_000 }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        (stamps) => {
          const raw = base(
            stamps.map((x) => x.start),
            stamps.map((x) => x.start + x.length),
          );
          let previous = -Infinity;
          let fixes = 0;
          const starts: number[] = [];
          const ends: number[] = [];
          for (const x of stamps) {
            const start = Math.max(x.start, previous);
            if (start !== x.start) fixes++;
            const end = Math.max(x.start + x.length, start);
            if (end !== x.start + x.length) fixes++;
            starts.push(start);
            ends.push(end);
            previous = start;
          }
          const tl = timeline(raw.turns);
          expect(Array.from(tl.start)).toEqual(starts);
          expect(Array.from(tl.end)).toEqual(ends);
          expect(tl.warnings).toHaveLength(fixes);
          const a = replay(raw, explicit);
          const b = replay(base(starts, ends), explicit);
          expect(a.totals).toEqual(b.totals);
          expect(a.warnings).toHaveLength(fixes);
          expect(b.warnings).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('zero-length segments', () => {
  it('prices a prompt with empty blocks like the prompt without them', () => {
    const plain = session([
      [0, 0, [seg('system', 3000, 'sys'), seg('user', 400, 'u0')], 50],
      [10_000, 2, [seg('assistant', 50, 'a0'), seg('tool_result', 700, 'r1')], 60],
      [20_000, 1, [seg('summary', 300, 's')], 70],
    ]);
    const padded = session([
      [
        0,
        0,
        [
          seg('system', 0, 'empty-sys'),
          seg('system', 3000, 'sys'),
          seg('tools', 0, 'no-tools'),
          seg('user', 400, 'u0'),
          seg('user', 0, 'empty-user'),
        ],
        50,
      ],
      [
        10_000,
        5,
        [
          seg('assistant', 50, 'a0'),
          seg('tool_result', 0, 'empty-result'),
          seg('tool_result', 700, 'r1'),
        ],
        60,
      ],
      [20_000, 3, [seg('summary', 0, 'empty-summary'), seg('summary', 300, 's')], 70],
    ]);
    for (const profile of [explicit, automatic]) {
      const models = profile === explicit ? {} : { 'syn-large': 'syn-auto-large' };
      const a = replay(plain, profile, { modelAliases: models });
      const b = replay(padded, profile, { modelAliases: models });
      expect(
        b.turns.map((c) => [c.freshTokens, c.cacheWriteTokens, c.cacheReadTokens, c.total]),
      ).toEqual(
        a.turns.map((c) => [c.freshTokens, c.cacheWriteTokens, c.cacheReadTokens, c.total]),
      );
    }
  });

  it('handles a prompt made only of empty blocks and a turn without output', () => {
    const s = session([
      [0, 0, [seg('system', 0, 'a'), seg('user', 0, 'b')], 0],
      [1000, 2, [seg('user', 0, 'c')], 0],
      [2000, 3, [seg('user', 2000, 'd')], 10],
      [3000, 4, [], 10],
    ]);
    const ledger = replay(s, explicit);
    expect(ledger.turns.map((c) => c.promptTokens)).toEqual([0, 0, 2000, 2000]);
    expect(ledger.turns.map((c) => c.total)).toEqual([
      0,
      0,
      2000 * 6_250_000 + 10 * 25_000_000,
      2000 * 500_000 + 10 * 25_000_000,
    ]);
    expect(optimalSchedule(s, explicit).total).toBeLessThanOrEqual(ledger.totals.total);
  });

  it('property: inserting empty blocks changes no token count and no cost', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 8, maxModels: 2, mixedLifetimes: true }),
        fc.nat({ max: 1000 }),
        ({ profile, session: s, assumptions }, seed) => {
          // Anchored placement needs two breakpoints; under tail placement the lookback window
          // counts blocks, empty ones included, so the property is about anchored placement.
          fc.pre(profile.cache.mode !== 'explicit' || profile.cache.maxBreakpoints >= 2);
          const a = replay(s, profile, { ...assumptions, placement: 'anchored' });
          const b = replay(withEmptyBlocks(s, seed), profile, {
            ...assumptions,
            placement: 'anchored',
          });
          const row = (c: Ledger['turns'][number]) => [
            c.promptTokens,
            c.freshTokens,
            c.cacheWriteTokens,
            c.cacheReadTokens,
            c.total,
          ];
          expect(b.turns.map(row)).toEqual(a.turns.map(row));
        },
      ),
      { numRuns: 300 },
    );
  });
});

/**
 * The same session with empty blocks added. The blocks after a segment are a function of the
 * prompt up to and including that segment, so two padded prompts share a prefix exactly when
 * the prompts themselves do. Inside the leading system/tools run the empty block is a system
 * block, so the stable prefix keeps its token count.
 */
function withEmptyBlocks(s: Session, seed: number): Session {
  const prompts = expandPrompts(s.turns);
  let previous: Segment[] = [];
  const turns = s.turns.map((t, i) => {
    const prompt: Segment[] = [];
    let chain = String(seed);
    let leading = true;
    for (const x of prompts[i]!) {
      prompt.push(x);
      chain += `/${x.kind}:${x.hash}`; // a block is identified by its role and its hash
      leading = leading && (x.kind === 'system' || x.kind === 'tools');
      let h = 2166136261;
      for (let k = 0; k < chain.length; k++) h = Math.imul(h ^ chain.charCodeAt(k), 16777619);
      for (let k = 0; k < (h >>> 0) % 3; k++) {
        prompt.push(seg(leading ? 'system' : 'other', 0, `empty${String(k)}@${chain}`));
      }
    }
    let keep = 0;
    while (
      keep < previous.length &&
      keep < prompt.length &&
      previous[keep]!.hash === prompt[keep]!.hash &&
      previous[keep]!.kind === prompt[keep]!.kind
    ) {
      keep++;
    }
    previous = prompt;
    return { ...t, keep, append: prompt.slice(keep) };
  });
  return { ...s, turns };
}

describe('very long sessions', () => {
  const long = (turnCount: number, tokensPerTurn: number): Session => {
    const turns: Turn[] = [];
    for (let i = 0; i < turnCount; i++) {
      turns.push({
        startMs: i * 20_000,
        endMs: i * 20_000 + 5_000,
        model: i % 97 === 96 ? 'syn-medium' : 'syn-large',
        keep: i === 0 ? 0 : i + 1,
        append:
          i === 0
            ? [seg('system', 4000, 'sys'), seg('user', tokensPerTurn, 'u0')]
            : [seg('tool_result', tokensPerTurn, `r${String(i)}`)],
        outputTokens: 30,
      });
    }
    return { schema: TRACE_SCHEMA, id: 'long', turns };
  };

  it('replays a generated 10,000-turn session exactly and in well under a second', () => {
    const scenario = { ...SCENARIOS.mission, turns: [10_000, 10_000] as [number, number] };
    const s = synthesize({ scenario: { ...scenario, spawnProbability: 0 }, seed: 1 })[0]!;
    expect(s.turns.length).toBeGreaterThanOrEqual(10_000);
    replay(long(200, 7), explicit); // warm up the code path before timing
    const started = performance.now();
    const ledger = replay(s, explicit);
    const elapsed = performance.now() - started;
    expect(ledger.turns).toHaveLength(s.turns.length);
    expect(elapsed).toBeLessThan(1000);
    expect(BigInt(ledger.totals.total)).toBe(bigTotal(ledger, explicit));
    // The trace survives a round trip at this size.
    const again = parseTrace(serializeTrace([s]))[0]!;
    expect(replay(again, explicit).totals).toEqual(ledger.totals);
  });

  it('replays 10,000 turns that only ever append in well under a second, every cent accounted for', () => {
    const s = long(10_000, 7);
    replay(long(200, 7), explicit); // warm up the code path before timing
    const started = performance.now();
    const ledger = replay(s, explicit);
    const elapsed = performance.now() - started;
    // Without entry folding this took more than two seconds: one live entry per turn.
    expect(elapsed).toBeLessThan(1000);
    expect(ledger.turns).toHaveLength(10_000);
    // Every breakpoint the session placed on the large model is still alive at the end.
    expect(ledger.turns[9_999]!.cacheAfter.find((c) => c.model === 'syn-large')!.liveEntries).toBe(
      10_000 - 103 + 1,
    );
    expect(BigInt(ledger.totals.total)).toBe(bigTotal(ledger, explicit));
    expect(ledger.totals.total).toBe(ledger.turns.reduce((n, c) => n + c.total, 0));
    // 103 detours to the medium model and back: 206 switches.
    expect(ledger.switches).toBe(206);
    // Every turn after the first reads the whole previous prompt on the large model.
    const large = ledger.turns.filter((c) => c.model === 'syn-large');
    expect(large.slice(1).every((c) => c.cacheReadTokens > 0)).toBe(true);
  });

  it('prices the generated mission scenario, its longest session included', () => {
    const sessions = synthesize({ scenario: 'mission', seed: 3, sessions: 1 });
    const main = sessions[0]!;
    expect(main.turns.length).toBeGreaterThan(300);
    for (const s of sessions) {
      const ledger = replay(s, explicit);
      expect(BigInt(ledger.totals.total)).toBe(bigTotal(ledger, explicit));
    }
  });

  it('refuses a total past the exact range instead of rounding it', () => {
    // 4,000 turns that each write 600,000 new tokens at $6.25 per MTok: $3.75 a turn, $15,000
    // in all, and the exact range ends near $9,007.
    const s = long(4000, 600_000);
    s.turns.forEach((t, i) => {
      t.startMs = i * 400_000;
      t.endMs = t.startMs + 1000;
      t.model = 'syn-large';
    });
    expect(() => replay(s, explicit)).toThrowError(RangeError);
    expect(() => replay(s, explicit)).toThrowError(/not an exactly representable integer/);
  });
});

describe('unknown models and classes', () => {
  const s = session([
    [0, 0, [seg('system', 3000, 'sys'), seg('user', 400, 'u0')], 50, 'vendor-large-2026'],
    [10_000, 2, [seg('tool_result', 500, 'r1')], 60, 'vendor-small-2026'],
  ]);

  it('names the unknown model, the models the profile has, and the way out', () => {
    for (const run of [() => replay(s, explicit), () => reconcile(s, explicit)]) {
      expect(run).toThrowError(TraceError);
      expect(run).toThrowError(
        /unknown model "vendor-large-2026": profile "generic-explicit" has syn-large, syn-medium, syn-small\. Pass a modelAliases map/,
      );
    }
  });

  it('needs no mapping for questions that choose the models themselves', () => {
    // The hindsight optimum and the policies assign models of the profile to every turn and
    // never read the names recorded in the trace.
    const best = optimalSchedule(s, explicit);
    expect(best.assignment.every((m) => explicit.models.some((x) => x.id === m))).toBe(true);
    expect(regret(s, { kind: 'cache-blind' }, explicit).optimal).toBe(best.total);
  });

  it('prices the session once every name is mapped', () => {
    const modelAliases = { 'vendor-large-2026': 'syn-large', 'vendor-small-2026': 'syn-small' };
    const renamed = session([
      [0, 0, [seg('system', 3000, 'sys'), seg('user', 400, 'u0')], 50, 'syn-large'],
      [10_000, 2, [seg('tool_result', 500, 'r1')], 60, 'syn-small'],
    ]);
    expect(replay(s, explicit, { modelAliases }).totals).toEqual(replay(renamed, explicit).totals);
    expect(() =>
      replay(s, explicit, { modelAliases: { 'vendor-large-2026': 'syn-large' } }),
    ).toThrowError(/unknown model "vendor-small-2026"/);
    expect(() =>
      replay(s, explicit, { modelAliases: { ...modelAliases, 'vendor-small-2026': 'nowhere' } }),
    ).toThrowError(/unknown model "vendor-small-2026"/);
  });

  it('rejects an assignment or a model list that names a model the profile lacks', () => {
    const renamed = session([[0, 0, [seg('system', 3000, 'sys')], 50, 'syn-large']]);
    expect(() => reprice(renamed, ['syn-huge'], explicit)).toThrowError(/unknown model "syn-huge"/);
    expect(() => optimalSchedule(renamed, explicit, { models: ['syn-huge'] })).toThrowError(
      /syn-huge/,
    );
    expect(() => reprice(renamed, [], explicit)).toThrowError(/1 turn/);
  });

  it('rejects a lifetime class or a profile that does not exist', () => {
    const odd = session([[0, 0, [seg('system', 3000, 'sys')], 50]], (t) => (t.lifetime = '24h'));
    expect(() => replay(odd, explicit)).toThrowError(ProfileError);
    expect(() => replay(odd, explicit)).toThrowError(
      /lifetime "24h" is not in profile "generic-explicit" \(it has: 5m, 1h\)/,
    );
    expect(() => replay(odd, explicit, { lifetime: '1h' })).not.toThrow();
    expect(() => loadProfile('no-such-profile')).toThrowError(
      /no profile "no-such-profile"; shipped profiles are: /,
    );
  });

  it('reports a turn that no model of the profile can run', () => {
    const hard = session([[0, 0, [seg('system', 3000, 'sys')], 50]], (t) => (t.minTier = 9));
    expect(() => replay(hard, explicit)).toThrowError(InfeasibleError);
    expect(() => optimalSchedule(hard, explicit)).toThrowError(InfeasibleError);
    const soft = replay(hard, explicit, { tierPolicy: 'penalty', retryPenaltyPermille: 500 });
    expect(soft.turns[0]!.penaltyCost).toBe((3000 * 6_250_000 + 50 * 25_000_000) / 2);
  });
});

describe('exact integer arithmetic', () => {
  it('keeps one-picodollar line items exact over a hundred thousand additions', () => {
    const tiny: Profile = validateProfile({
      ...structuredClone(explicit),
      id: 'tiny',
      cache: { ...explicit.cache, minCacheableTokens: 1_000_000_000 },
      models: [
        {
          id: 'syn-large',
          tier: 1,
          input: 1,
          cacheRead: 1,
          cacheWrite: { '5m': 1, '1h': 1 },
          output: 3,
        },
      ],
    });
    const turns: Turn[] = [];
    for (let i = 0; i < 100_000; i++) {
      turns.push({
        startMs: i,
        endMs: i,
        model: 'syn-large',
        keep: 0,
        append: [seg('user', 1, 'u')],
        outputTokens: 1,
      });
    }
    const ledger = replay({ schema: TRACE_SCHEMA, id: 'tiny', turns }, tiny);
    // 100,000 x (1 token x 1 + 1 token x 3) picodollars = $0.0000004, to the last digit.
    expect(ledger.totals.total).toBe(400_000);
    expect(ledger.totals.input).toBe(100_000);
    expect(ledger.totals.output).toBe(300_000);
  });

  it('property: every total equals the BigInt sum of tokens times price', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 10, maxModels: 3, mixedLifetimes: true }),
        ({ profile, session: s, assumptions }) => {
          let ledger: Ledger;
          try {
            ledger = replay(s, profile, assumptions);
          } catch (err) {
            if (err instanceof InfeasibleError) return;
            throw err;
          }
          const lifetime = assumptions.lifetime;
          const priced = lifetime === undefined ? ledger : ledger;
          expect(BigInt(ledger.totals.total)).toBe(bigTotal(priced, profile));
          const parts = ledger.totals;
          expect(
            parts.input + parts.cacheWrite + parts.cacheRead + parts.output + parts.penalty,
          ).toBe(parts.total - ledger.keepAlives.reduce((n, k) => n + k.total, 0));
          for (const c of ledger.turns) {
            for (const v of [
              c.inputCost,
              c.cacheWriteCost,
              c.cacheReadCost,
              c.outputCost,
              c.total,
            ]) {
              expect(Number.isSafeInteger(v)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('serialises costs as integers, never in exponent or fractional form', () => {
    const s = synthesize({ scenario: 'implementation', seed: 5, sessions: 1 })[0]!;
    const json = JSON.stringify(replay(s, explicit).totals);
    expect(json).toMatch(/^\{("[a-zA-Z]+":\d+,?)+\}$/);
  });

  it('rounds an expected-retry surcharge to the nearest picodollar', () => {
    const tiny: Profile = validateProfile({
      ...structuredClone(explicit),
      id: 'tiny-penalty',
      models: [
        {
          id: 'syn-large',
          tier: 1,
          input: 3,
          cacheRead: 3,
          cacheWrite: { '5m': 3, '1h': 3 },
          output: 7,
        },
      ],
    });
    const s = session([[0, 0, [seg('user', 111, 'u')], 1]], (t) => (t.minTier = 2));
    // base = 111 x 3 + 1 x 7 = 340 picodollars; 333 thousandths of it is 113.22, rounded to 113.
    const ledger = replay(s, tiny, { tierPolicy: 'penalty', retryPenaltyPermille: 333 });
    expect(ledger.turns[0]!.penaltyCost).toBe(113);
    expect(ledger.totals.total).toBe(453);
  });
});
