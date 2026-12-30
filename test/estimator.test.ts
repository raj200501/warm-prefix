/**
 * The Bayesian remaining-turns estimator and the two break-even variants built on a horizon
 * that is not a fixed guess: one learnt during the session, one read off the future.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  breakEvenBayesPolicy,
  breakEvenClairvoyantPolicy,
  breakEvenPolicy,
  DEFAULT_RUN_PRIOR,
  fitRunPriors,
  InfeasibleError,
  loadProfile,
  makePolicy,
  optimalSchedule,
  posteriorRemaining,
  regret,
  remainingRunLengths,
  reprice,
  runLengths,
  runPolicy,
  TRACE_SCHEMA,
  updateRunPrior,
} from '../src/index.js';
import type { Decision, Policy, Session, Turn } from '../src/index.js';
import { arbInstance } from './arbitraries.js';

const explicit = loadProfile('generic-explicit');
const scale = Number(process.env['WARM_PREFIX_FC_SCALE'] ?? '1');
const L = 'syn-large';
const S = 'syn-small';

/** tiers[i] is the minimum tier of turn i; requests start `gapMs` apart. */
function phased(tiers: readonly number[], gapMs: number): Session {
  const turns: Turn[] = [];
  tiers.forEach((minTier, i) => {
    turns.push({
      startMs: i * gapMs,
      endMs: i * gapMs + 2_000,
      model: L,
      keep: i === 0 ? 0 : i + 2,
      append:
        i === 0
          ? [
              { kind: 'system', tokens: 4_000, hash: 'sys' },
              { kind: 'tools', tokens: 6_000, hash: 'tools' },
              { kind: 'user', tokens: 20_000, hash: 'u0' },
            ]
          : [{ kind: 'tool_result', tokens: 1_000, hash: `r${String(i)}` }],
      outputTokens: 300,
      minTier,
    });
  });
  return { schema: TRACE_SCHEMA, id: 'phased', turns };
}

/** Twelve one-turn stretches a cheaper model may take, then one of twenty turns. */
function detoursThenStretch(): Session {
  const tiers = [3];
  for (let i = 0; i < 12; i++) tiers.push(1, 3);
  for (let i = 0; i < 20; i++) tiers.push(1);
  tiers.push(3);
  return phased(tiers, 200_000);
}

const letters = (assignment: readonly string[]): string =>
  assignment.map((m) => (m === L ? 'L' : m === S ? 's' : 'm')).join('');

describe('run-length prior', () => {
  it('is updated by completed runs as a weighted mean', () => {
    expect(updateRunPrior({ meanRun: 8, weight: 1 }, [])).toEqual({ meanRun: 8, weight: 1 });
    // (1 * 8 + 4 + 12) / (1 + 2)
    expect(updateRunPrior({ meanRun: 8, weight: 1 }, [4, 12])).toEqual({ meanRun: 8, weight: 3 });
    expect(updateRunPrior({ meanRun: 8, weight: 1 }, [1, 1, 1])).toEqual({
      meanRun: 11 / 4,
      weight: 4,
    });
    // Updating in two steps is the same as in one.
    const once = updateRunPrior(DEFAULT_RUN_PRIOR, [3, 9, 2, 30]);
    const twice = updateRunPrior(updateRunPrior(DEFAULT_RUN_PRIOR, [3, 9]), [2, 30]);
    expect(twice.weight).toBe(once.weight);
    expect(twice.meanRun).toBeCloseTo(once.meanRun, 12);
  });

  it('rejects priors that are not proper', () => {
    for (const bad of [
      { meanRun: 0.5, weight: 1 },
      { meanRun: Number.NaN, weight: 1 },
      { meanRun: 8, weight: 0 },
      { meanRun: 8, weight: -1 },
      { meanRun: 8, weight: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => updateRunPrior(bad, [3])).toThrowError(RangeError);
      expect(() => posteriorRemaining(bad, [], 1)).toThrowError(RangeError);
    }
  });

  it('is fitted per tier on a corpus', () => {
    const corpus = [phased([3, 1, 1, 3, 1], 20_000), phased([1, 1, 1, 1, 1, 1], 20_000)];
    expect(runLengths(corpus[0]!, 1)).toEqual([2, 1]);
    const priors = fitRunPriors(corpus, [1, 3, 3]);
    expect(Object.keys(priors).sort()).toEqual(['1', '3']);
    // Tier 1: runs of 2, 1 and 6 on top of one prior run of 8.
    expect(priors['1']).toEqual({ meanRun: (8 + 2 + 1 + 6) / 4, weight: 4 });
    // Tier 3 may run everything: one run per session.
    expect(priors['3']).toEqual({ meanRun: (8 + 5 + 6) / 3, weight: 3 });
  });
});

describe('posterior remaining turns', () => {
  it('starts at the prior mean and grows while a run lasts', () => {
    expect(posteriorRemaining(DEFAULT_RUN_PRIOR, [], 1)).toBe(8);
    expect(posteriorRemaining(DEFAULT_RUN_PRIOR, [], 5)).toBe(12);
    // Three runs of two turns pull it down: (8 + 6) / 4, then one more turn survived.
    expect(posteriorRemaining(DEFAULT_RUN_PRIOR, [2, 2, 2], 1)).toBe(3.5);
    expect(posteriorRemaining(DEFAULT_RUN_PRIOR, [2, 2, 2], 3)).toBe(4);
    // A heavy prior hardly moves.
    expect(posteriorRemaining({ meanRun: 2, weight: 1_000 }, [40], 1)).toBeCloseTo(2.038, 3);
  });

  it('is the mean of 1/p under the Beta posterior of the geometric model', () => {
    // Integrate by Simpson's rule: E[1/p] = B(a - 1, b) / B(a, b) for p ~ Beta(a, b).
    const integral = (f: (p: number) => number): number => {
      const n = 20_000;
      let sum = f(0) + f(1);
      for (let i = 1; i < n; i++) sum += f(i / n) * (i % 2 === 1 ? 4 : 2);
      return sum / (3 * n);
    };
    for (const [prior, completed, age] of [
      [{ meanRun: 8, weight: 1 }, [] as number[], 1],
      [{ meanRun: 8, weight: 1 }, [3, 5], 4],
      [{ meanRun: 3, weight: 2 }, [1, 1, 7], 2],
      [{ meanRun: 12, weight: 3 }, [20], 9],
    ] as const) {
      const ends = completed.length;
      const survived = completed.reduce((n, l) => n + l - 1, 0) + (age - 1);
      const a = prior.weight + 1 + ends;
      const b = prior.weight * (prior.meanRun - 1) + survived;
      const density = (p: number): number => p ** (a - 1) * (1 - p) ** (b - 1);
      const overP = (p: number): number => p ** (a - 2) * (1 - p) ** (b - 1);
      const expected = integral(overP) / integral(density);
      expect(posteriorRemaining(prior, completed, age)).toBeCloseTo(expected, 6);
    }
  });

  it('property: between the prior mean and what was seen, and monotone in the age', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1, max: 60, noNaN: true }),
        fc.double({ min: 0.05, max: 20, noNaN: true }),
        fc.array(fc.integer({ min: 1, max: 80 }), { maxLength: 12 }),
        fc.integer({ min: 1, max: 80 }),
        (meanRun, weight, completed, age) => {
          const prior = { meanRun, weight };
          const now = posteriorRemaining(prior, completed, age);
          expect(now).toBeGreaterThanOrEqual(1);
          expect(posteriorRemaining(prior, completed, age + 1)).toBeGreaterThan(now);
          // With no run in progress the estimate is a weighted mean of the prior mean and
          // the mean of the completed runs, so it lies between them.
          const fresh = posteriorRemaining(prior, completed, 1);
          if (completed.length > 0) {
            const seen = completed.reduce((n, l) => n + l, 0) / completed.length;
            expect(fresh).toBeGreaterThanOrEqual(Math.min(meanRun, seen) - 1e-9);
            expect(fresh).toBeLessThanOrEqual(Math.max(meanRun, seen) + 1e-9);
          } else {
            expect(fresh).toBeCloseTo(meanRun, 9);
          }
          // Evidence outweighs any prior in the end.
          const many = Array<number>(5_000).fill(3);
          expect(posteriorRemaining(prior, many, 1)).toBeCloseTo(3, 0);
        },
      ),
      { numRuns: 300 * scale },
    );
  });
});

describe('true remaining run lengths', () => {
  it('counts the turns left in each stretch', () => {
    const s = phased([3, 1, 1, 3, 1], 20_000);
    expect(remainingRunLengths(s, 1)).toEqual([0, 2, 1, 0, 1]);
    expect(remainingRunLengths(s, 2)).toEqual([0, 2, 1, 0, 1]);
    expect(remainingRunLengths(s, 3)).toEqual([5, 4, 3, 2, 1]);
    expect(remainingRunLengths({ ...s, turns: [] }, 1)).toEqual([]);
  });

  it('property: agrees with runLengths', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 3 }), { maxLength: 40 }),
        fc.integer({ min: 1, max: 3 }),
        (tiers, tier) => {
          const s = phased(tiers, 20_000);
          const remaining = remainingRunLengths(s, tier);
          // A run starts where the turn before it is not in a run.
          const starts = remaining.filter((r, i) => r > 0 && (i === 0 || remaining[i - 1] === 0));
          expect(starts).toEqual(runLengths(s, tier));
          remaining.forEach((r, i) => {
            if (r > 1) expect(remaining[i + 1]).toBe(r - 1);
          });
        },
      ),
      { numRuns: 300 * scale },
    );
  });
});

describe('break-even with a horizon that is not a fixed guess', () => {
  const session = detoursThenStretch();

  it('shows a policy the earlier runs of each model, and nothing later', () => {
    const seen: Decision[] = [];
    const spy: Policy = {
      name: 'spy',
      choose: (d) => {
        seen.push(structuredClone(d));
        return L;
      },
    };
    runPolicy(phased([3, 1, 1, 3, 1, 3, 1], 20_000), spy, explicit);
    const small = (t: number) => seen[t]!.models.find((m) => m.id === S)!;
    const large = (t: number) => seen[t]!.models.find((m) => m.id === L)!;
    expect(seen.map((_, t) => small(t).feasibleRun)).toEqual([0, 1, 2, 0, 1, 0, 1]);
    expect(seen.map((_, t) => small(t).pastRuns)).toEqual([[], [], [], [2], [2], [2, 1], [2, 1]]);
    expect(seen.map((_, t) => large(t).feasibleRun)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(seen.every((d) => d.models.find((m) => m.id === L)!.pastRuns.length === 0)).toBe(true);
  });

  it('learns that the detours are short and stops taking them', () => {
    const best = optimalSchedule(session, explicit);
    expect(letters(best.assignment)).toBe(`${'L'.repeat(25)}${'s'.repeat(20)}L`);
    // A fixed horizon of 40 turns takes every one-turn detour and pays a rewrite each time.
    const fixed = runPolicy(session, breakEvenPolicy(40), explicit);
    expect(letters(fixed.assignment)).toBe(`${'Ls'.repeat(12)}L${'s'.repeat(20)}L`);
    // The same guess as a prior worth one run: five detours, then the evidence wins.
    const learnt = runPolicy(session, breakEvenBayesPolicy({ meanRun: 40, weight: 1 }), explicit);
    expect(letters(learnt.assignment)).toBe(`${'Ls'.repeat(5)}${'L'.repeat(36)}`);
    expect(learnt.ledger.totals.total).toBeLessThan(fixed.ledger.totals.total);
    // The default prior and a confident short one never leave the frontier model here.
    for (const p of [
      breakEvenBayesPolicy(),
      breakEvenBayesPolicy({ meanRun: 2, weight: 1_000 }),
      makePolicy({ kind: 'break-even-bayes' }),
    ]) {
      expect(p.name).toBe('break-even-bayes');
      expect(letters(runPolicy(session, p, explicit).assignment)).toBe('L'.repeat(46));
    }
    // Priors per tier take precedence over the common one.
    const perTier = makePolicy({
      kind: 'break-even-bayes',
      prior: { meanRun: 2, weight: 1_000 },
      tierPriors: { '1': { meanRun: 40, weight: 1 } },
    });
    expect(runPolicy(session, perTier, explicit).assignment).toEqual(learnt.assignment);
  });

  it('with the true horizon the rule finds the optimum of that session', () => {
    const r = regret(session, breakEvenClairvoyantPolicy(session), explicit);
    expect(r.policy).toBe('break-even-clairvoyant');
    expect(r.regret).toBe(0);
    expect(letters(r.assignment)).toBe(`${'L'.repeat(25)}${'s'.repeat(20)}L`);
  });

  it('property: both are priced like reprice and never beat the optimum; the Bayesian one is online', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 8, maxModels: 3, mixedLifetimes: true }), (inst) => {
        const policies = [
          breakEvenBayesPolicy(),
          breakEvenBayesPolicy({ meanRun: 2, weight: 0.5 }, { '1': { meanRun: 20, weight: 3 } }, 0),
          breakEvenClairvoyantPolicy(inst.session, 0),
        ];
        let best: number;
        try {
          best = optimalSchedule(inst.session, inst.profile, inst.assumptions).total;
        } catch (e) {
          expect(e).toBeInstanceOf(InfeasibleError);
          for (const p of policies) {
            expect(() => runPolicy(inst.session, p, inst.profile, inst.assumptions)).toThrowError(
              InfeasibleError,
            );
          }
          return;
        }
        policies.forEach((p, i) => {
          const run = runPolicy(inst.session, p, inst.profile, inst.assumptions);
          expect(run.ledger.totals.total).toBe(
            reprice(inst.session, run.assignment, inst.profile, inst.assumptions).totals.total,
          );
          expect(run.ledger.totals.total).toBeGreaterThanOrEqual(best);
          if (i === 2) return; // the clairvoyant horizon looks ahead by design
          const k = Math.floor(inst.session.turns.length / 2);
          const head = { ...inst.session, turns: inst.session.turns.slice(0, k) };
          expect(runPolicy(head, p, inst.profile, inst.assumptions).assignment).toEqual(
            run.assignment.slice(0, k),
          );
        });
      }),
      { numRuns: 1_000 * scale },
    );
  });
});
