/**
 * Keep-alive scheduling: the cost model is checked against the simulator, the competitive
 * bounds against worst-case gaps, and the Bayes rule against every other ping limit.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  bayesLimit,
  chooseLifetime,
  coverageMs,
  economics,
  expectedLimitCost,
  gapSurvival,
  keepAlivePlan,
  limitCost,
  loadProfile,
  offlineCost,
  pingsNeeded,
  randomizedLimits,
  ratesOf,
  rentOrBuyLimit,
  reprice,
  Rng,
  sampleGap,
  TRACE_SCHEMA,
} from '../src/index.js';
import type { Economics, GapModel, KeepAlive, KeepAliveState, Session } from '../src/index.js';

const explicit = loadProfile('generic-explicit');
const large = explicit.models[0]!;
const scale = Number(process.env['WARM_PREFIX_FC_SCALE'] ?? '1');
const E_RATIO = Math.E / (Math.E - 1);

/** Economics with a ping cost r and a miss cost B given directly. */
const econ = (r: number, b: number, ttlMs = 300_000, marginMs = 5_000): Economics => ({
  pingCost: r,
  missCost: b,
  ttlMs,
  intervalMs: ttlMs - marginMs,
  maxPings: 1_000_000,
});

/** A ping cost r and a miss cost B = r * k + extra, so B / r stays small enough to enumerate. */
const arbCosts = fc
  .tuple(
    fc.integer({ min: 1, max: 5_000 }),
    fc.integer({ min: 0, max: 60 }),
    fc.integer({ min: 0, max: 4_999 }),
  )
  .map(([r, k, extra]) => ({ r, b: r * k + (extra % r) + (k === 0 ? 1 : 0) }));

/** Gaps an adversary would pick: one millisecond either side of every boundary. */
function adversarialGaps(e: Economics, upTo: number): number[] {
  const gaps: number[] = [1, e.intervalMs, e.ttlMs - 1];
  for (let j = 0; j <= upTo; j++) {
    for (const d of [-1, 0, 1]) {
      gaps.push(coverageMs(e, j) + d, (j + 1) * e.intervalMs + d);
    }
  }
  return gaps.filter((g) => g > 0);
}

/** True when a request at this gap arrives inside the safety margin after a ping went out. */
const inMargin = (e: Economics, gap: number): boolean => {
  const k = Math.ceil(gap / e.intervalMs) - 1;
  return k >= 1 && gap < coverageMs(e, k - 1);
};

describe('keep-alive cost model', () => {
  it('matches the worked example: 100,000 warm tokens on the large model', () => {
    const state: KeepAliveState = {
      rates: ratesOf(large, explicit.cache),
      warmTokens: 100_000,
      ttlMs: 300_000,
    };
    const e = economics(state);
    // A ping reads 100,000 tokens at $0.50/MTok plus one output token: 50,025 micro-dollars.
    expect(e.pingCost).toBe(50_025_000_000);
    // A miss writes them at $6.25 instead of reading them at $0.50: 575,000 micro-dollars.
    expect(e.missCost).toBe(575_000_000_000);
    expect(e.intervalMs).toBe(295_000);
    // 575,000 / 50,025 = 11.49..., so the ping limit is 11 or 10.
    // Worst case 1 + 11 * 50,025 / 575,000 = 1.957; stopping at 10 would give
    // (500,250 + 575,000) / 550,275 = 1.954, which is the better of the two.
    expect(rentOrBuyLimit(e)).toEqual({ limit: 10, ratio: (500_250 + 575_000) / 550_275 });
    expect(pingsNeeded(e, 299_999)).toBe(0);
    expect(pingsNeeded(e, 300_000)).toBe(1);
    expect(pingsNeeded(e, 594_999)).toBe(1);
    expect(pingsNeeded(e, 595_000)).toBe(2);
    // A 20-minute gap needs 4 pings (coverage 300 + 4 * 295 = 1,480 s): 200,100 < 575,000.
    const plan = keepAlivePlan(state, { kind: 'fixed', gapMs: 1_200_000 });
    expect(plan).toMatchObject({ rule: 'offline', pings: 4, expectedCost: 4 * 50_025_000_000 });
    expect(plan.scheduleMs).toEqual([295_000, 590_000, 885_000, 1_180_000]);
    // A one-hour gap would need 12 pings (600,300): cheaper to let it expire.
    expect(keepAlivePlan(state, { kind: 'fixed', gapMs: 3_600_000 })).toMatchObject({
      pings: 0,
      expectedCost: 575_000_000_000,
    });
  });

  it('equals the difference between simulated ledgers for every ping limit and gap', () => {
    const warm = 40_000;
    const state: KeepAliveState = {
      rates: ratesOf(large, explicit.cache),
      warmTokens: warm,
      ttlMs: 300_000,
    };
    const e = economics(state);
    const session = (gap: number): Session => ({
      schema: TRACE_SCHEMA,
      id: 'gap',
      turns: [
        {
          startMs: 0,
          endMs: 2_000,
          model: 'syn-large',
          keep: 0,
          append: [
            { kind: 'system', tokens: 2_000, hash: 'sys' },
            { kind: 'tools', tokens: 1_000, hash: 'tools' },
            { kind: 'user', tokens: warm - 3_000, hash: 'u0' },
          ],
          outputTokens: 100,
        },
        {
          startMs: gap,
          endMs: gap + 2_000,
          model: 'syn-large',
          keep: 3,
          append: [{ kind: 'tool_result', tokens: 500, hash: 'r1' }],
          outputTokens: 100,
        },
      ],
    });
    const models = ['syn-large', 'syn-large'];
    const warmTotal = reprice(session(1_000), models, explicit).totals.total;
    for (const limit of [0, 1, 2, 3, 5]) {
      for (const gap of adversarialGaps(e, 6)) {
        const keepAlives: KeepAlive[] = [];
        for (let i = 1; i <= limit && i * e.intervalMs < gap; i++) {
          keepAlives.push({ afterTurn: 0, atMs: i * e.intervalMs, model: 'syn-large' });
        }
        const ledger = reprice(session(gap), models, explicit, { keepAlives });
        expect(ledger.warnings).toEqual([]);
        expect(ledger.totals.total - warmTotal).toBe(limitCost(e, limit, gap));
      }
    }
  });
});

describe('rent-or-buy', () => {
  it('never exceeds its bound, and an adversarial gap attains it', () => {
    fc.assert(
      fc.property(arbCosts, fc.integer({ min: 20_000, max: 4_000_000 }), ({ r, b }, ttl) => {
        const e = econ(r, b, ttl, Math.min(5_000, Math.floor(ttl / 10)));
        const { limit, ratio } = rentOrBuyLimit(e);
        expect(ratio).toBeLessThan(2);
        let worst = 1;
        for (const gap of adversarialGaps(e, limit + 3)) {
          const cost = limitCost(e, limit, gap);
          const opt = offlineCost(e, gap);
          // One extra ping at most, and only for a request inside the safety margin.
          expect(cost).toBeLessThanOrEqual(ratio * opt * (1 + 1e-12) + (inMargin(e, gap) ? r : 0));
          if (!inMargin(e, gap) && opt > 0) worst = Math.max(worst, cost / opt);
        }
        expect(worst).toBeCloseTo(ratio, 9);
        // Any other ping limit has a worse worst case.
        for (const other of [limit - 1, limit + 1]) {
          if (other < 0) continue;
          let otherWorst = 1;
          for (const gap of adversarialGaps(e, limit + 4)) {
            const opt = offlineCost(e, gap);
            if (!inMargin(e, gap) && opt > 0) {
              otherWorst = Math.max(otherWorst, limitCost(e, other, gap) / opt);
            }
          }
          expect(otherWorst).toBeGreaterThanOrEqual(ratio * (1 - 1e-12));
        }
      }),
      { numRuns: 2_000 * scale },
    );
  });

  it('never pings when a ping costs more than a miss', () => {
    expect(rentOrBuyLimit(econ(10, 10))).toEqual({ limit: 0, ratio: 1 });
    expect(rentOrBuyLimit(econ(11, 10))).toEqual({ limit: 0, ratio: 1 });
    expect(randomizedLimits(econ(11, 10))).toEqual({ probabilities: [1], ratio: 1 });
  });
});

describe('randomized rent-or-buy', () => {
  it('has the same expected ratio against every gap, at most e / (e - 1)', () => {
    fc.assert(
      fc.property(arbCosts, ({ r, b }) => {
        fc.pre(b > r);
        const e = econ(r, b);
        const { probabilities, ratio } = randomizedLimits(e);
        const det = rentOrBuyLimit(e);
        expect(probabilities.length).toBe(Math.ceil(b / r));
        expect(probabilities.reduce((x, y) => x + y, 0)).toBeCloseTo(1, 12);
        for (const p of probabilities) expect(p).toBeGreaterThanOrEqual(0);
        expect(ratio).toBeLessThanOrEqual(E_RATIO);
        expect(ratio).toBeLessThanOrEqual(det.ratio + 1e-12);
        for (const gap of adversarialGaps(e, probabilities.length + 2)) {
          const opt = offlineCost(e, gap);
          if (inMargin(e, gap) || opt === 0) continue;
          let expected = 0;
          probabilities.forEach((p, j) => {
            expected += p * limitCost(e, j, gap);
          });
          expect(expected / opt).toBeCloseTo(ratio, 9);
        }
      }),
      { numRuns: 2_000 * scale },
    );
  });

  it('reproduces the classical values', () => {
    // b = 2: 4/3. b = 3: 27/19. Large b: e / (e - 1).
    expect(randomizedLimits(econ(1, 2)).ratio).toBeCloseTo(4 / 3, 12);
    expect(randomizedLimits(econ(1, 3)).ratio).toBeCloseTo(27 / 19, 12);
    expect(randomizedLimits(econ(1, 100_000)).ratio).toBeCloseTo(E_RATIO, 4);
    const plan = keepAlivePlan(
      { rates: ratesOf(large, explicit.cache), warmTokens: 100_000, ttlMs: 300_000 },
      { kind: 'unknown' },
      { rule: 'randomized', random: 0.999 },
    );
    expect(plan.pings).toBe(11);
    expect(plan.distribution).toHaveLength(12);
    expect(plan.competitiveRatio).toBeLessThan(E_RATIO);
  });
});

describe('Bayes-optimal stopping', () => {
  const models: GapModel[] = [
    { kind: 'exponential', meanMs: 240_000 },
    { kind: 'exponential', meanMs: 3_600_000 },
    { kind: 'lognormal', medianMs: 400_000, sigma: 1.2 },
    { kind: 'pareto', minMs: 20_000, alpha: 1.1 },
  ];

  it('is never beaten by another ping limit on an empirical distribution', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 2_000 }),
        fc.integer({ min: 1, max: 60_000 }),
        fc.array(fc.integer({ min: 1, max: 6_000_000 }), { minLength: 1, maxLength: 40 }),
        (r, b, samplesMs) => {
          const e = econ(r, b);
          const model: GapModel = { kind: 'empirical', samplesMs };
          const best = bayesLimit(e, model);
          const mean = (limit: number): number =>
            samplesMs.reduce((sum, g) => sum + limitCost(e, limit, g), 0) / samplesMs.length;
          expect(best.expectedCost).toBeCloseTo(mean(best.limit), 6);
          for (let j = 0; j <= 25; j++) {
            expect(best.expectedCost).toBeLessThanOrEqual(mean(j) + 1e-6);
          }
          // Knowing the distribution is worth something, knowing the gap is worth more.
          const opt = samplesMs.reduce((sum, g) => sum + offlineCost(e, g), 0) / samplesMs.length;
          expect(best.expectedCost).toBeGreaterThanOrEqual(opt - 1e-6);
          expect(best.expectedCost).toBeLessThanOrEqual(
            expectedLimitCost(e, rentOrBuyLimit(e).limit, model) + 1e-6,
          );
        },
      ),
      { numRuns: 1_000 * scale },
    );
  });

  it('agrees with sampling for the parametric gap models', () => {
    const e = econ(50_025, 575_000);
    for (const model of models) {
      const rng = new Rng(7);
      const samplesMs = Array.from({ length: 40_000 }, () => sampleGap(model, rng));
      for (const x of [60_000, 300_000, 1_500_000]) {
        const freq = samplesMs.filter((g) => g >= x).length / samplesMs.length;
        expect(Math.abs(freq - gapSurvival(model, x))).toBeLessThan(0.01);
      }
      const { limit, expectedCost } = bayesLimit(e, model);
      const sampled = samplesMs.reduce((s, g) => s + limitCost(e, limit, g), 0) / samplesMs.length;
      expect(Math.abs(sampled - expectedCost) / expectedCost).toBeLessThan(0.03);
      expect(
        keepAlivePlan(
          { rates: { read: 0, write: 0, output: 0 }, warmTokens: 0, ttlMs: 300_000 },
          model,
        ).pings,
      ).toBe(0);
    }
  });

  it('pings through short gaps and gives up on heavy tails', () => {
    const state: KeepAliveState = {
      rates: ratesOf(large, explicit.cache),
      warmTokens: 100_000,
      ttlMs: 300_000,
    };
    // Memoryless gaps: the decision is the same after every ping, so all or nothing.
    const short = keepAlivePlan(state, { kind: 'exponential', meanMs: 240_000 });
    expect(short.rule).toBe('bayes');
    expect(short.pings).toBeGreaterThan(20);
    expect(keepAlivePlan(state, { kind: 'exponential', meanMs: 6 * 3_600_000 }).pings).toBe(0);
    expect(() => keepAlivePlan(state, { kind: 'unknown' }, { rule: 'bayes' })).toThrowError(
      RangeError,
    );
    expect(() =>
      keepAlivePlan(state, short.rule === 'bayes' ? { kind: 'unknown' } : models[0]!, {
        rule: 'offline',
      }),
    ).toThrowError(RangeError);
  });
});

describe('lifetime class at write time', () => {
  const state = {
    read: large.cacheRead,
    output: large.output,
    classes: explicit.cache.lifetimes.map((l) => ({
      id: l.id,
      ttlMs: l.ttlMs,
      write: large.cacheWrite[l.id]!,
    })),
    writeTokens: 2_000,
    warmTokens: 100_000,
  };

  it('takes the short class for short gaps and the long class for long ones', () => {
    // A 30 s gap: both classes hit; 5m writes 2,000 tokens at $6.25, 1h at $10.
    const quick = chooseLifetime(state, { kind: 'fixed', gapMs: 30_000 });
    expect(quick.lifetime).toBe('5m');
    expect(quick.expectedCost).toBe(2_000 * 6_250_000);
    expect(quick.alternatives.map((a) => a.expectedCost)).toEqual([
      2_000 * 6_250_000,
      2_000 * 10_000_000,
    ]);
    // A 20-minute gap: 5m needs 4 pings (200,100), 1h needs none and pays 7,500 more now.
    const slow = chooseLifetime(state, { kind: 'fixed', gapMs: 1_200_000 });
    expect(slow.lifetime).toBe('1h');
    expect(slow.expectedCost).toBe(2_000 * 10_000_000);
    expect(slow.alternatives[0]!.expectedCost).toBe(2_000 * 6_250_000 + 4 * 50_025_000_000);
  });

  it('prices each class with its own best ping limit under a distribution', () => {
    const model: GapModel = { kind: 'lognormal', medianMs: 600_000, sigma: 1 };
    const choice = chooseLifetime(state, model);
    for (const alt of choice.alternatives) {
      expect(choice.expectedCost).toBeLessThanOrEqual(alt.expectedCost);
      expect(alt.expectedCost).toBe(alt.writeCost + alt.plan.expectedCost!);
    }
    expect(() => chooseLifetime(state, { kind: 'unknown' })).toThrowError(RangeError);
    expect(() => chooseLifetime({ ...state, classes: [] }, model)).toThrowError(RangeError);
  });
});

describe('the worked example of docs/THEORY.md, section 5', () => {
  const state: KeepAliveState = {
    rates: ratesOf(large, explicit.cache, '5m'),
    warmTokens: 100_000,
    ttlMs: 300_000,
  };

  it('prices the ping and the miss and finds both limits', () => {
    const e = economics(state);
    expect(e.pingCost).toBe(50_025_000_000);
    expect(e.missCost).toBe(575_000_000_000);
    expect(e.intervalMs).toBe(295_000);
    const b = 575_000 / 50_025;
    expect(Math.ceil(b) - 1).toBe(11);
    const deterministic = rentOrBuyLimit(e);
    expect(deterministic.limit).toBe(10);
    expect(deterministic.ratio).toBeCloseTo((10 * 50_025 + 575_000) / (11 * 50_025), 12);
    expect(deterministic.ratio.toFixed(3)).toBe('1.954');
    expect(((11 * 50_025 + 575_000) / 575_000).toFixed(3)).toBe('1.957');
    const randomized = randomizedLimits(e);
    expect(randomized.probabilities).toHaveLength(12);
    expect(randomized.ratio).toBeCloseTo(1 / (1 - (11 / b) * (1 - 1 / b) ** 11), 12);
    expect(randomized.ratio.toFixed(3)).toBe('1.542');
  });
});
