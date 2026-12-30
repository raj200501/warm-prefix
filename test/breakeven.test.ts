/**
 * Every break-even form is checked against the simulator: the closed form must name exactly
 * the first turn count at which the ledger of one choice drops below the ledger of the other.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  breakEven,
  compactionBreakEven,
  compactionTerms,
  firstPositive,
  firstPositiveNumeric,
  forkCost,
  forkSpecBreakEven,
  loadProfile,
  pays,
  ratesOf,
  reprice,
  runCost,
  shouldSwitch,
  specCost,
  switchBreakEven,
  TRACE_SCHEMA,
} from '../src/index.js';
import type { Segment, Session, Turn } from '../src/index.js';

const explicit = loadProfile('generic-explicit');
const automatic = loadProfile('generic-automatic');
const scale = Number(process.env['WARM_PREFIX_FC_SCALE'] ?? '1');
const GAP = 10_000;

function turnAt(i: number, model: string, keep: number, append: Segment[], out: number): Turn {
  return { startMs: i * GAP, endMs: i * GAP + 1_000, model, keep, append, outputTokens: out };
}

const lead = (system: number, tools: number): Segment[] => [
  { kind: 'system', tokens: system, hash: 'sys' },
  { kind: 'tools', tokens: tools, hash: 'tools' },
];

/** `count` turns on one model: a first prompt of `first` tokens after the lead, then +growth. */
function linear(
  model: string,
  first: number,
  growth: number,
  output: number,
  count: number,
  stable: Segment[] = lead(2_000, 1_000),
): Session {
  const turns: Turn[] = [];
  for (let i = 0; i < count; i++) {
    turns.push(
      i === 0
        ? turnAt(0, model, 0, [...stable, { kind: 'user', tokens: first, hash: 'u0' }], output)
        : turnAt(
            i,
            model,
            stable.length + i,
            [{ kind: 'tool_result', tokens: growth, hash: `g${String(i)}` }],
            output,
          ),
    );
  }
  return { schema: TRACE_SCHEMA, id: 'linear', turns };
}

const total = (s: Session, assignment: string[], profile = explicit): number =>
  reprice(s, assignment, profile).totals.total;

describe('runCost', () => {
  it('equals the ledger of a cold run with steady growth (explicit breakpoints)', () => {
    for (const model of explicit.models) {
      const rates = ratesOf(model, explicit.cache);
      for (const n of [1, 2, 3, 10, 40]) {
        const s = linear(model.id, 5_000, 700, 300, n);
        const run = { promptTokens: 8_000, warmTokens: 0, growthPerTurn: 700, outputPerTurn: 300 };
        expect(runCost(rates, run, n)).toBe(total(s, Array<string>(n).fill(model.id)));
      }
    }
  });

  it('equals the ledger under automatic caching when prefixes fall on the read granularity', () => {
    // 1,024 minimum and 128-token steps: 4,864 = 1,024 + 30 * 128 and 1,280 = 10 * 128.
    const model = automatic.models[0]!;
    const rates = ratesOf(model, automatic.cache);
    expect(rates.write).toBe(model.input);
    const s = linear(model.id, 1_864, 1_280, 200, 12);
    const run = { promptTokens: 4_864, warmTokens: 0, growthPerTurn: 1_280, outputPerTurn: 200 };
    expect(runCost(rates, run, 12)).toBe(total(s, Array<string>(12).fill(model.id), automatic));
  });

  it('is zero for no turns and uses the long lifetime price when asked', () => {
    const large = explicit.models.find((m) => m.id === 'syn-large')!;
    const run = { promptTokens: 9_000, warmTokens: 0, growthPerTurn: 0, outputPerTurn: 0 };
    expect(runCost(ratesOf(large, explicit.cache), run, 0)).toBe(0);
    expect(runCost(ratesOf(large, explicit.cache, '1h'), run, 1)).toBe(9_000 * 10_000_000);
    expect(() => ratesOf(large, explicit.cache, 'nope')).toThrowError(RangeError);
  });
});

describe('firstPositive', () => {
  it('agrees with a linear search on random quadratics', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -50, max: 50 }),
        fc.integer({ min: -4_000, max: 4_000 }),
        fc.integer({ min: -200_000, max: 200_000 }),
        (a2, b2, c) => {
          // Halves, as produced by runPolynomial.
          const q = { a: a2 / 2, b: b2 / 2, c };
          const f = (n: number): number => q.a * n * n + q.b * n + q.c;
          const closed = firstPositive(q);
          expect(closed !== null && closed > 5_000 ? null : closed).toBe(
            firstPositiveNumeric(f, 5_000),
          );
        },
      ),
      { numRuns: 20_000 * scale },
    );
  });

  it('handles the edge cases', () => {
    expect(firstPositive({ a: 0, b: 0, c: 1 })).toBe(1);
    expect(firstPositive({ a: 0, b: 0, c: 0 })).toBeNull();
    expect(firstPositive({ a: 0, b: 1, c: -10 })).toBe(11);
    expect(firstPositive({ a: 1, b: -2, c: 1 })).toBe(2); // double root at 1
    expect(firstPositive({ a: -1, b: 7, c: -12 })).toBeNull(); // positive only on (3, 4)
    expect(firstPositive({ a: -1, b: 7.5, c: -12.5 })).toBe(3); // positive on (2.5, 5)
  });

  it('reports a break-even at or beyond 2^53 turns as never instead of searching for it', () => {
    // Past 2^53, n + 1 === n: each of these used to loop forever.
    expect(firstPositive({ a: 0, b: 1, c: -1e16 })).toBeNull();
    expect(firstPositive({ a: 0, b: 1, c: -(2 ** 53) })).toBeNull();
    expect(firstPositive({ a: 0.5, b: -1e16, c: -1 })).toBeNull();
    expect(firstPositive({ a: 1e-3, b: -1e14, c: -5 })).toBeNull();
    expect(firstPositive({ a: 0, b: 1, c: -(2 ** 53 - 1) })).toBeNull();
    // The last answers below the limit are still found, exactly.
    expect(firstPositive({ a: 0, b: 1, c: -(2 ** 52) })).toBe(2 ** 52 + 1);
    expect(firstPositive({ a: 0, b: 1, c: -(2 ** 53 - 2) })).toBe(Number.MAX_SAFE_INTEGER);
    // Not a number in, never out.
    expect(firstPositive({ a: Number.NaN, b: 1, c: 1 })).toBeNull();
    expect(firstPositive({ a: 1, b: Number.NaN, c: -4 })).toBeNull();
    expect(firstPositive({ a: 0, b: 1, c: Number.NEGATIVE_INFINITY })).toBeNull();
  });

  it('finds the sign change next to the root on coefficients up to 1e12', () => {
    const coefficient = fc.integer({ min: -1e12, max: 1e12 });
    fc.assert(
      fc.property(coefficient, coefficient, coefficient, (a2, b2, c) => {
        const q = { a: a2 / 2, b: b2 / 2, c };
        const f = (n: number): number => q.a * n * n + q.b * n + q.c;
        const n = firstPositive(q);
        if (n === null) {
          // A convex or a rising linear cost difference turns positive below 2^53 here.
          expect(q.a > 0 || (q.a === 0 && q.b > 0)).toBe(false);
          return;
        }
        expect(Number.isSafeInteger(n) && n >= 1).toBe(true);
        expect(f(n)).toBeGreaterThan(0);
        if (n > 1) expect(f(n - 1)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 20_000 * scale },
    );
  });

  it('ends, and is right, when the leading terms are rounding residues', () => {
    // What the break-even policies hand over when two models cost the same per token: a, or a
    // and b, are what floating point left of an exact zero, next to coefficients ten or
    // twenty orders of magnitude larger. The roots then lie anywhere up to far beyond 2^53.
    const sign = fc.constantFrom(-1, 1);
    const residue = fc.oneof(
      fc.constant(0),
      fc.tuple(sign, fc.integer({ min: -40, max: -10 })).map(([s, e]) => s * 2 ** e),
    );
    const large = fc
      .tuple(sign, fc.double({ min: 1, max: 1e12, noNaN: true }))
      .map(([s, x]) => s * x);
    fc.assert(
      fc.property(residue, fc.oneof(residue, large), large, (a, b, c) => {
        const f = (n: number): number => a * n * n + b * n + c;
        const n = firstPositive({ a, b, c });
        if (n === null) {
          // Never positive, or not before 2^53 turns: then it is not positive half-way there.
          if (a > 0 || (a === 0 && b > 0)) expect(f(2 ** 52)).toBeLessThanOrEqual(0);
          return;
        }
        expect(Number.isSafeInteger(n) && n >= 1).toBe(true);
        expect(f(n)).toBeGreaterThan(0);
        if (n > 1) expect(f(n - 1)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 20_000 * scale },
    );
  });

  it('is not thrown off by a linear term that dwarfs the others', () => {
    // b^2 swallows 4ac, so the textbook formula loses the root. The answer is still the first
    // integer at which the polynomial, as evaluated, is positive, and it is found at once.
    for (const q of [
      { a: 0.5, b: 1e30, c: -1e31 },
      { a: 0.5, b: 1e20, c: -1e33 },
      { a: -0.5, b: 1e20, c: -1e33 },
    ]) {
      const f = (n: number): number => q.a * n * n + q.b * n + q.c;
      const n = firstPositive(q)!;
      expect(f(n)).toBeGreaterThan(0);
      expect(f(n - 1)).toBeLessThanOrEqual(0);
      const linearRoot = -q.c / q.b;
      expect(Math.abs(n - linearRoot)).toBeLessThanOrEqual(1 + 1e-6 * linearRoot);
    }
  });
});

/**
 * Switch: `warmup` turns on the current model, then N turns either on the same model or on a
 * candidate that starts cold. The first N at which the candidate's ledger is lower must be
 * the break-even the closed form reports.
 */
function switchCase(
  current: string,
  candidate: string,
  first: number,
  growth: number,
  output: number,
  warmup: number,
): { closed: number | null; numeric: number | null; simulated: number | null } {
  const horizon = 60;
  const cur = ratesOf(
    explicit.models.find((m) => m.id === current)!,
    explicit.cache,
  );
  const cand = ratesOf(
    explicit.models.find((m) => m.id === candidate)!,
    explicit.cache,
  );
  const prompt = 3_000 + first + warmup * growth;
  const state = {
    promptTokens: prompt,
    growthPerTurn: growth,
    outputPerTurn: output,
    current: { rates: cur, warmTokens: prompt - growth },
  };
  const cold = { rates: cand, warmTokens: 0 };
  let simulated: number | null = null;
  for (let n = 1; n <= horizon && simulated === null; n++) {
    const s = linear(current, first, growth, output, warmup + n);
    const head = Array<string>(warmup).fill(current);
    const stay = total(s, [...head, ...Array<string>(n).fill(current)]);
    const go = total(s, [...head, ...Array<string>(n).fill(candidate)]);
    if (go < stay) simulated = n;
  }
  const closed = switchBreakEven(state, cold).turns;
  const numeric = switchBreakEven(state, cold, { numeric: true, limit: horizon }).turns;
  return { closed: closed !== null && closed > horizon ? null : closed, numeric, simulated };
}

describe('switch break-even', () => {
  it('matches the worked example: 80,000 warm tokens, large to small', () => {
    // Stay: 0.5 * 80,000 + 6.25 * 1,500 + 25 * 400 = 59,375 micro-dollars on the first turn.
    // Go:   0.25 * 81,500 + 1 * 400 = 20,775: switching pays from the first turn.
    const r = switchCase('syn-large', 'syn-small', 77_000, 1_500, 400, 1);
    expect(r).toEqual({ closed: 1, numeric: 1, simulated: 1 });
    // Large to medium: 1.25 * 81,500 + 5 * 400 = 103,875 on the first turn against 59,375,
    // then 12,025 against 60,125 on the second: 115,900 < 119,500, so it pays from turn 2.
    const m = switchCase('syn-large', 'syn-medium', 77_000, 1_500, 400, 1);
    expect(m.closed).toBe(m.simulated);
    expect(m.closed).toBe(2);
  });

  it('never pays to move to a dearer model', () => {
    const r = switchCase('syn-small', 'syn-large', 20_000, 500, 300, 2);
    expect(r).toEqual({ closed: null, numeric: null, simulated: null });
  });

  it('closed form, numeric fallback and simulator agree on random states', () => {
    const ids = explicit.models.map((m) => m.id);
    fc.assert(
      fc.property(
        fc.constantFrom(...ids),
        fc.constantFrom(...ids),
        fc.integer({ min: 0, max: 60_000 }),
        fc.integer({ min: 0, max: 4_000 }),
        fc.integer({ min: 0, max: 3_000 }),
        fc.integer({ min: 1, max: 4 }),
        (current, candidate, first, growth, output, warmup) => {
          fc.pre(current !== candidate);
          const r = switchCase(current, candidate, first, growth, output, warmup);
          expect(r.closed).toBe(r.simulated);
          expect(r.numeric).toBe(r.simulated);
        },
      ),
      { numRuns: 300 * scale },
    );
  });

  it('shouldSwitch prices both branches like the simulator and applies hysteresis', () => {
    const cur = ratesOf(explicit.models[0]!, explicit.cache);
    const cand = ratesOf(explicit.models[1]!, explicit.cache);
    const state = {
      promptTokens: 43_000,
      growthPerTurn: 1_000,
      outputPerTurn: 500,
      current: { rates: cur, warmTokens: 42_000 },
    };
    const s = linear('syn-large', 39_000, 1_000, 500, 1 + 6);
    const stay = total(s, Array<string>(7).fill('syn-large'));
    const go = total(s, ['syn-large', ...Array<string>(6).fill('syn-medium')]);
    const first = total(linear('syn-large', 39_000, 1_000, 500, 1), ['syn-large']);
    const d = shouldSwitch(state, { rates: cand, warmTokens: 0 }, { remainingTurns: 6 });
    expect(d.stayCost).toBe(stay - first);
    expect(d.switchCost).toBe(go - first);
    expect(d.savings).toBe(stay - go);
    expect(d.switch).toBe(true);
    expect(d.rewarmCost).toBe((cand.write - cand.read) * 42_000);
    // The same decision is refused once the required margin exceeds the savings.
    const margin = d.savings / d.rewarmCost;
    expect(
      shouldSwitch(
        state,
        { rates: cand, warmTokens: 0 },
        { remainingTurns: 6, hysteresis: margin + 0.01 },
      ).switch,
    ).toBe(false);
    // A certain return to an expired cache: (write - read) on the prompt and what was added.
    const back = shouldSwitch(
      state,
      { rates: cand, warmTokens: 0 },
      { remainingTurns: 6, returnProbability: 1, cacheSurvives: 0 },
    );
    expect(back.returnCost).toBe((cur.write - cur.read) * (43_000 + 5 * 1_000));
    expect(back.switchCost).toBe(d.switchCost + back.returnCost);
  });

  it('a certain return to an expired cache costs what the simulator charges', () => {
    // 1 warm-up turn on large, 3 turns on small 110 s apart (330 s: the large entry is gone),
    // then back on large; compared with staying on large throughout.
    const wide = (models: string[]): number => {
      const s = linear('syn-large', 39_000, 1_000, 500, 5);
      s.turns.forEach((t, i) => {
        t.startMs = i * 110_000;
        t.endMs = t.startMs + 1_000;
      });
      return total(s, models);
    };
    const stay = wide(Array<string>(5).fill('syn-large'));
    const away = wide(['syn-large', 'syn-small', 'syn-small', 'syn-small', 'syn-large']);
    const cur = ratesOf(explicit.models[0]!, explicit.cache);
    const cand = ratesOf(explicit.models[2]!, explicit.cache);
    const d = shouldSwitch(
      {
        promptTokens: 43_000,
        growthPerTurn: 1_000,
        outputPerTurn: 500,
        current: { rates: cur, warmTokens: 42_000 },
      },
      { rates: cand, warmTokens: 0 },
      { remainingTurns: 3, returnProbability: 1, cacheSurvives: 0 },
    );
    // Both branches end with the same turn back on large apart from the return cost.
    expect(d.stayCost - d.switchCost).toBe(stay - away);
  });
});

/**
 * Compaction: `warmup` turns, then either N more turns, or a summarisation request followed
 * by N turns on lead + summary.
 */
function compactionCase(
  history: number,
  summary: number,
  instruction: number,
  growth: number,
  summarizer: string | undefined,
): { closed: number | null; simulated: number | null; numeric: number | null } {
  const horizon = 80;
  const model = 'syn-large';
  const stable = lead(2_000, 1_000);
  const rates = ratesOf(explicit.models[0]!, explicit.cache);
  const state = {
    rates,
    promptTokens: 3_000 + history,
    stableTokens: 3_000,
    summaryTokens: summary,
    instructionTokens: instruction,
    ...(summarizer === undefined
      ? {}
      : {
          summarizer: ratesOf(
            explicit.models.find((m) => m.id === summarizer)!,
            explicit.cache,
          ),
        }),
  };
  let simulated: number | null = null;
  for (let n = 1; n <= horizon && simulated === null; n++) {
    const plain = linear(model, history, growth, 300, 1 + n, stable);
    const keepOn = total(plain, Array<string>(1 + n).fill(model));
    const turns: Turn[] = [
      turnAt(0, model, 0, [...stable, { kind: 'user', tokens: history, hash: 'u0' }], 300),
      turnAt(
        1,
        summarizer ?? model,
        3,
        [{ kind: 'user', tokens: instruction, hash: 'q' }],
        summary,
      ),
    ];
    for (let i = 1; i <= n; i++) {
      turns.push(
        i === 1
          ? turnAt(
              2,
              model,
              2,
              [
                { kind: 'summary', tokens: summary, hash: 'sum' },
                { kind: 'tool_result', tokens: growth, hash: 'g1' },
              ],
              300,
            )
          : turnAt(
              1 + i,
              model,
              2 + i,
              [{ kind: 'tool_result', tokens: growth, hash: `g${String(i)}` }],
              300,
            ),
      );
    }
    const compacted: Session = { schema: TRACE_SCHEMA, id: 'compacted', turns };
    const withIt = total(
      compacted,
      turns.map((t) => t.model),
    );
    if (withIt < keepOn) simulated = n;
  }
  const closed = compactionBreakEven(state).turns;
  return {
    closed: closed !== null && closed > horizon ? null : closed,
    simulated,
    numeric: compactionBreakEven(state, { numeric: true, limit: horizon }).turns,
  };
}

describe('compaction break-even', () => {
  it('matches the worked example: 120,000 tokens of history to a 4,000-token summary', () => {
    // Summarising on the session model: read 123,000 + write 500 + 4,000 output = 164,625.
    // One-time cost = 164,625 + 6.25 * 4,000 - 0.5 * 120,000 = 129,625 micro-dollars.
    // Each later turn saves 0.5 * 116,000 = 58,000, so (N - 1) * 58,000 > 129,625 from N = 4.
    const rates = ratesOf(explicit.models[0]!, explicit.cache);
    const terms = compactionTerms({
      rates,
      promptTokens: 123_000,
      stableTokens: 3_000,
      summaryTokens: 4_000,
      instructionTokens: 500,
    });
    expect(terms.oneTimeCost).toBe(129_625_000_000);
    expect(terms.savingPerTurn).toBe(58_000_000_000);
    expect(compactionCase(120_000, 4_000, 500, 1_500, undefined)).toEqual({
      closed: 4,
      simulated: 4,
      numeric: 4,
    });
  });

  it('never pays when the summary is as long as the history', () => {
    expect(compactionCase(5_000, 5_000, 200, 500, undefined).closed).toBeNull();
  });

  it('closed form and simulator agree on random states, with either summarizer', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2_000, max: 150_000 }),
        fc.integer({ min: 0, max: 12_000 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.integer({ min: 0, max: 3_000 }),
        fc.constantFrom(undefined, 'syn-small', 'syn-medium'),
        (history, summary, instruction, growth, summarizer) => {
          const r = compactionCase(history, summary, instruction, growth, summarizer);
          expect(r.closed).toBe(r.simulated);
          expect(r.numeric).toBe(r.simulated);
        },
      ),
      { numRuns: 150 * scale },
    );
  });
});

/**
 * Fork or spec. A fork continues the parent's prompt on the parent's model, so it is priced
 * as the continuation of a one-turn parent session. A spec child is its own session; a warm
 * child system prompt is produced by an earlier worker with the same system prompt.
 */
function spawnCase(
  parentPrompt: number,
  task: number,
  spec: number,
  childSystem: number,
  warm: boolean,
  growth: number,
  output: number,
  child: string,
): { closed: number | null; simulated: number | null; forkOk: boolean; specOk: boolean } {
  const horizon = 60;
  const parentRates = ratesOf(explicit.models[0]!, explicit.cache);
  const childRates = ratesOf(
    explicit.models.find((m) => m.id === child)!,
    explicit.cache,
  );
  const state = {
    parent: parentRates,
    child: childRates,
    parentPromptTokens: parentPrompt,
    taskTokens: task,
    specTokens: spec,
    childSystemTokens: childSystem,
    childSystemWarm: warm,
    growthPerTurn: growth,
    outputPerTurn: output,
  };
  let simulated: number | null = null;
  let forkOk = true;
  let specOk = true;
  for (let n = 1; n <= horizon; n++) {
    // Fork: parent turn, then n child turns continuing its prompt.
    const forkTurns: Turn[] = [
      turnAt(0, 'syn-large', 0, [...lead(parentPrompt - 1_000, 1_000)], 0),
    ];
    for (let i = 1; i <= n; i++) {
      forkTurns.push(
        turnAt(
          i,
          'syn-large',
          1 + i,
          [{ kind: 'user', tokens: i === 1 ? task : growth, hash: `f${String(i)}` }],
          output,
        ),
      );
    }
    const forked: Session = { schema: TRACE_SCHEMA, id: 'fork', turns: forkTurns };
    const fork =
      total(forked, Array<string>(1 + n).fill('syn-large')) -
      total({ ...forked, turns: forkTurns.slice(0, 1) }, ['syn-large']);
    // Spec: optionally an earlier worker to warm the child system prompt, then n child turns.
    const sys: Segment[] = [{ kind: 'system', tokens: childSystem, hash: 'worker-sys' }];
    const specTurns: Turn[] = [];
    let offset = 0;
    if (warm) {
      specTurns.push(turnAt(0, child, 0, [...sys, { kind: 'user', tokens: 50, hash: 'other' }], 0));
      offset = 1;
    }
    for (let i = 1; i <= n; i++) {
      specTurns.push(
        i === 1
          ? turnAt(
              offset,
              child,
              warm ? 1 : 0,
              warm
                ? [{ kind: 'user', tokens: spec, hash: 'spec' }]
                : [...sys, { kind: 'user', tokens: spec, hash: 'spec' }],
              output,
            )
          : turnAt(
              offset + i - 1,
              child,
              i,
              [{ kind: 'tool_result', tokens: growth, hash: `s${String(i)}` }],
              output,
            ),
      );
    }
    const specced: Session = { schema: TRACE_SCHEMA, id: 'spec', turns: specTurns };
    const models = specTurns.map(() => child);
    const warmCost = warm ? total({ ...specced, turns: specTurns.slice(0, 1) }, [child]) : 0;
    const specTotal = total(specced, models) - warmCost + parentRates.output * spec;
    forkOk &&= fork === forkCost(state, n);
    specOk &&= specTotal === specCost(state, n);
    if (simulated === null && specTotal < fork) simulated = n;
  }
  const closed = forkSpecBreakEven(state).turns;
  return { closed: closed !== null && closed > horizon ? null : closed, simulated, forkOk, specOk };
}

describe('fork or spec break-even', () => {
  it('matches the worked example: a 60,000-token parent and a 1,200-token brief', () => {
    // Fork turn 1: 0.5 * 60,000 + 6.25 * 300 + 25 * 400 = 41,875 micro-dollars.
    // Spec: the brief costs 25 * 1,200 = 30,000 of parent output, then a cold child on medium:
    // 1.25 * 5,200 + 5 * 400 = 8,500. 38,500 < 41,875, so the spec child is cheaper at once.
    const r = spawnCase(60_000, 300, 1_200, 4_000, false, 800, 400, 'syn-medium');
    expect(r).toEqual({ closed: 1, simulated: 1, forkOk: true, specOk: true });
    // With a 12,000-token parent the fork wins at first and loses once re-reading adds up.
    const small = spawnCase(12_000, 300, 1_200, 4_000, false, 800, 400, 'syn-large');
    expect(small.closed).toBe(small.simulated);
    expect(small.closed).toBeGreaterThan(1);
  });

  it('closed form, cost functions and simulator agree on random states', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 3_000, max: 120_000 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.integer({ min: 100, max: 6_000 }),
        fc.integer({ min: 1_100, max: 12_000 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 3_000 }),
        fc.integer({ min: 0, max: 2_000 }),
        fc.constantFrom('syn-large', 'syn-medium', 'syn-small'),
        (parentPrompt, task, spec, childSystem, warm, growth, output, child) => {
          const r = spawnCase(parentPrompt, task, spec, childSystem, warm, growth, output, child);
          expect(r.forkOk).toBe(true);
          expect(r.specOk).toBe(true);
          expect(r.closed).toBe(r.simulated);
        },
      ),
      { numRuns: 100 * scale },
    );
  });

  it('breakEven dispatches to the three forms', () => {
    const rates = ratesOf(explicit.models[0]!, explicit.cache);
    const compaction = {
      rates,
      promptTokens: 123_000,
      stableTokens: 3_000,
      summaryTokens: 4_000,
      instructionTokens: 500,
    };
    expect(breakEven({ kind: 'compaction', state: compaction }).turns).toBe(4);
    expect(breakEven({ kind: 'compaction', state: compaction }, { numeric: true })).toEqual({
      turns: 4,
      method: 'numeric',
      oneTimeCost: 129_625_000_000,
      savingPerTurn: 58_000_000_000,
    });
  });
});

describe('the worked example of docs/THEORY.md, section 2', () => {
  const MICRO = 1_000_000; // picodollars in a micro-dollar
  const model = (id: string) => explicit.models.find((m) => m.id === id)!;
  const large = ratesOf(model('syn-large'), explicit.cache, '5m');
  const medium = ratesOf(model('syn-medium'), explicit.cache, '5m');
  const run = {
    promptTokens: 60_000,
    warmTokens: 58_500,
    growthPerTurn: 1_500,
    outputPerTurn: 400,
  };
  const state = {
    current: { rates: large, warmTokens: 58_500 },
    promptTokens: 60_000,
    growthPerTurn: 1_500,
    outputPerTurn: 400,
  };
  const candidate = { rates: medium, warmTokens: 0 };
  const decide = (n: number, cacheSurvives: number) =>
    shouldSwitch(state, candidate, {
      remainingTurns: n,
      returnProbability: 1,
      cacheSurvives,
      hysteresis: 0.25,
    });
  const firstSwitch = (cacheSurvives: number): number => {
    let n = 1;
    while (!decide(n, cacheSurvives).switch) n++;
    return n;
  };

  it('breaks even at two turns', () => {
    expect([1, 2, 3].map((n) => runCost(large, run, n) / MICRO)).toEqual([48_625, 98_000, 148_125]);
    expect([1, 2, 3].map((n) => runCost(medium, { ...run, warmTokens: 0 }, n) / MICRO)).toEqual([
      77_000, 86_875, 96_900,
    ]);
    expect(switchBreakEven(state, candidate).turns).toBe(2);
  });

  it('pays from 3 turns on with the way back, and from 13 if the cache does not survive', () => {
    expect(decide(2, 1)).toMatchObject({
      switch: false,
      returnCost: 17_250 * MICRO,
      savings: -6_125 * MICRO,
      rewarmCost: 67_275 * MICRO,
    });
    expect(decide(3, 1)).toMatchObject({
      switch: true,
      returnCost: 25_875 * MICRO,
      savings: 25_350 * MICRO,
    });
    expect(decide(3, 0)).toMatchObject({
      switch: false,
      returnCost: 362_250 * MICRO,
      savings: -311_025 * MICRO,
    });
    expect(firstSwitch(1)).toBe(3);
    expect(firstSwitch(0)).toBe(13);
  });
});

describe('a switch between models that cost the same per turn', () => {
  // 23 price units at one token per token against 20 units at 1.15 tokens per token: on a
  // prompt that neither grows nor produces output, a turn costs the same on both in exact
  // arithmetic. In floating point the difference is a rounding residue, +6e-8 picodollars
  // per turn against a cold start of 4.1 millidollars, which puts the break-even about 7e16
  // turns out, past 2^53.
  const rates = (units: number): { read: number; write: number; output: number } => ({
    read: units * 10_000,
    write: units * 125_000,
    output: units * 500_000,
  });
  const state = {
    promptTokens: 1_548,
    growthPerTurn: 0,
    outputPerTurn: 0,
    current: { rates: rates(23), warmTokens: 1_548 },
  };
  const candidate = { rates: rates(20), warmTokens: 0, tokenizerRatio: 1.15 };

  it('is reported as never paying instead of being searched for', () => {
    expect(switchBreakEven(state, candidate)).toEqual({ turns: null, method: 'closed-form' });
    expect(breakEven({ kind: 'switch', state, candidate }).turns).toBeNull();
    const decision = shouldSwitch(state, candidate, { remainingTurns: 1_000 });
    expect(decision.switch).toBe(false);
    expect(decision.breakEvenTurns).toBeNull();
    // The numeric fallback agrees within its own limit.
    expect(switchBreakEven(state, candidate, { numeric: true, limit: 10_000 }).turns).toBeNull();
  });
});

describe('which side is ahead after a number of turns', () => {
  const ids = explicit.models.map((m) => m.id);
  const ratesFor = (id: string): ReturnType<typeof ratesOf> =>
    ratesOf(
      explicit.models.find((m) => m.id === id)!,
      explicit.cache,
    );
  const question = (
    current: string,
    candidate: string,
    prompt: number,
    growth: number,
    output: number,
    warm: number,
    candidateWarm: number,
  ): {
    kind: 'switch';
    state: Parameters<typeof switchBreakEven>[0];
    candidate: Parameters<typeof switchBreakEven>[1];
  } => ({
    kind: 'switch',
    state: {
      promptTokens: prompt,
      growthPerTurn: growth,
      outputPerTurn: output,
      current: { rates: ratesFor(current), warmTokens: Math.min(warm, prompt) },
    },
    candidate: { rates: ratesFor(candidate), warmTokens: Math.min(candidateWarm, prompt) },
  });
  const states = [
    fc.constantFrom(...ids),
    fc.constantFrom(...ids),
    fc.integer({ min: 1, max: 100_000 }),
    fc.integer({ min: 0, max: 2_000 }),
    fc.integer({ min: 0, max: 3_000 }),
    fc.integer({ min: 0, max: 100_000 }),
    fc.integer({ min: 0, max: 100_000 }),
  ] as const;

  it('is the comparison of the two costs wherever both are exact', () => {
    fc.assert(
      fc.property(...states, fc.integer({ min: 1, max: 200 }), (...args) => {
        const turns = args[7];
        const q = question(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
        const cost = (rates: ReturnType<typeof ratesOf>, warmTokens: number): number =>
          runCost(
            rates,
            {
              promptTokens: q.state.promptTokens,
              warmTokens,
              growthPerTurn: q.state.growthPerTurn,
              outputPerTurn: q.state.outputPerTurn,
            },
            turns,
          );
        const stay = cost(q.state.current.rates, q.state.current.warmTokens);
        const go = cost(q.candidate.rates, q.candidate.warmTokens);
        expect(Number.isSafeInteger(stay) && Number.isSafeInteger(go)).toBe(true);
        expect(pays(q, turns)).toBe(go < stay);
      }),
      { numRuns: 500 * scale },
    );
  });

  it('agrees with breakEven on the turn it reports and on the turn before', () => {
    fc.assert(
      fc.property(...states, (...args) => {
        const q = question(args[0], args[1], args[2], args[3], args[4], args[5], args[6]);
        const turns = breakEven(q).turns;
        if (turns === null) {
          expect(pays(q, 1)).toBe(false);
          return;
        }
        expect(pays(q, turns)).toBe(true);
        if (turns > 1) expect(pays(q, turns - 1)).toBe(false);
      }),
      { numRuns: 500 * scale },
    );
  });

  it('tells two costs apart that are the same number once each has been rounded', () => {
    // Two price sheets one picodollar per output token apart. Moving costs $0.575 once and
    // saves 500 picodollars a turn, so it has paid after 1,150,000,000 turns. Each side has
    // cost about $71.9 million by then, where neighbouring numbers are 8,192 picodollars apart.
    const large = ratesFor('syn-large');
    const twin = { ...large, output: large.output - 1 };
    const q = {
      kind: 'switch' as const,
      state: {
        promptTokens: 100_000,
        growthPerTurn: 0,
        outputPerTurn: 500,
        current: { rates: large, warmTokens: 100_000 },
      },
      candidate: { rates: twin, warmTokens: 0 },
    };
    expect(breakEven(q).turns).toBe(1_150_000_001);
    const cost = (rates: typeof large, warmTokens: number, turns: number): number =>
      runCost(
        rates,
        { promptTokens: 100_000, warmTokens, growthPerTurn: 0, outputPerTurn: 500 },
        turns,
      );
    expect(cost(twin, 0, 1_150_000_001) < cost(large, 100_000, 1_150_000_001)).toBe(false);
    expect(pays(q, 1_150_000_000)).toBe(false);
    expect(pays(q, 1_150_000_001)).toBe(true);
  });

  it('answers for a compaction and for a worker on a brief as breakEven does', () => {
    const rates = ratesFor('syn-large');
    const compaction = {
      kind: 'compaction' as const,
      state: {
        rates,
        promptTokens: 123_000,
        stableTokens: 3_000,
        summaryTokens: 4_000,
        instructionTokens: 500,
      },
    };
    expect(breakEven(compaction).turns).toBe(4);
    expect([1, 2, 3, 4, 5].map((n) => pays(compaction, n))).toEqual([
      false,
      false,
      false,
      true,
      true,
    ]);
    const spawn = {
      kind: 'fork-spec' as const,
      state: {
        parent: rates,
        child: ratesFor('syn-small'),
        parentPromptTokens: 60_000,
        taskTokens: 300,
        specTokens: 1_200,
        childSystemTokens: 3_000,
        childSystemWarm: false,
        growthPerTurn: 1_500,
        outputPerTurn: 600,
      },
    };
    const turns = breakEven(spawn).turns;
    expect(turns).not.toBeNull();
    for (let n = 1; n <= 12; n++) {
      expect(pays(spawn, n)).toBe(specCost(spawn.state, n) < forkCost(spawn.state, n));
      expect(pays(spawn, n)).toBe(n >= (turns ?? Infinity));
    }
  });
});
