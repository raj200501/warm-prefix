/**
 * Remaining-turns estimator: an empirical survival curve fitted on a corpus of sessions.
 *
 * For a model of tier k, a "run" is a maximal stretch of consecutive turns that the model may
 * take (minTier <= k). How long such a run lasts decides whether moving to that model pays:
 * the run has to outlive the break-even. The curve stores the run lengths seen in the corpus;
 * the estimate for a run that has already lasted `age` turns is the mean residual life
 * E[L - age + 1 | L >= age], counting the turn about to be sent.
 */
import type { Session } from './types.js';

export interface SurvivalCurve {
  /** Run lengths per tier, sorted ascending. Keys are tiers as decimal strings. */
  runs: Record<string, number[]>;
  /** Sessions the curve was fitted on. */
  sessions: number;
}

/** Lengths of the maximal runs of turns with minTier <= tier in one session. */
export function runLengths(session: Session, tier: number): number[] {
  const out: number[] = [];
  let run = 0;
  for (const turn of session.turns) {
    if ((turn.minTier ?? 0) <= tier) {
      run++;
    } else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

/** Fits the curve for the given tiers (normally the tiers of the profile's models). */
export function fitSurvival(corpus: readonly Session[], tiers: readonly number[]): SurvivalCurve {
  const runs: Record<string, number[]> = {};
  for (const tier of new Set(tiers)) {
    const all: number[] = [];
    for (const s of corpus) all.push(...runLengths(s, tier));
    runs[String(tier)] = all.sort((a, b) => a - b);
  }
  return { runs, sessions: corpus.length };
}

/**
 * Expected number of turns left in a run that has lasted `age` turns including the one about
 * to be sent (age >= 1). 1 when the corpus has no run that long: the estimate is then "this
 * turn only", which makes a switch as unattractive as it can be.
 */
export function expectedRemaining(curve: SurvivalCurve, tier: number, age: number): number {
  const lengths = curve.runs[String(tier)];
  if (!lengths || lengths.length === 0) return 1;
  // First index with length >= age.
  let lo = 0;
  let hi = lengths.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lengths[mid]! >= age) hi = mid;
    else lo = mid + 1;
  }
  const count = lengths.length - lo;
  if (count === 0) return 1;
  let sum = 0;
  for (let i = lo; i < lengths.length; i++) sum += lengths[i]! - age + 1;
  return sum / count;
}

/** P(L >= age) for runs of the tier: the survival function itself, for reports. */
export function survival(curve: SurvivalCurve, tier: number, age: number): number {
  const lengths = curve.runs[String(tier)];
  if (!lengths || lengths.length === 0) return 0;
  let n = 0;
  for (const l of lengths) if (l >= age) n++;
  return n / lengths.length;
}

/**
 * Bayesian remaining-turns estimator. It needs no corpus: it starts from a prior and learns
 * from the runs the session itself has shown so far.
 *
 * Model: after each turn of a run, the run ends with probability p, the same after every turn
 * and unknown, so run lengths are geometric. With the prior p ~ Beta(a, b) the posterior after
 * seeing `ends` completed runs and `survived` turns that were followed by another turn of the
 * same run is Beta(a + ends, b + survived), and the expected number of turns left in the
 * current run, counting the turn about to be sent, is
 *
 *     E[1 / p] = (a + b + ends + survived - 1) / (a + ends - 1).
 *
 * The prior is written as a mean run length and a weight in runs: a = weight + 1 and
 * b = weight * (meanRun - 1), which turns the estimate into
 *
 *     (weight * meanRun + turns seen in runs) / (weight + completed runs),
 *
 * a weighted mean of the prior and of what was seen. A run that is still going counts its
 * turns and no end, so the estimate grows while a run lasts.
 */
export interface RunPrior {
  /** Prior mean run length in turns, at least 1. */
  meanRun: number;
  /** How many observed runs the prior is worth. Greater than 0. */
  weight: number;
}

/** A weak prior: one run of eight turns, the fixed horizon of the plain break-even rule. */
export const DEFAULT_RUN_PRIOR: RunPrior = { meanRun: 8, weight: 1 };

function checkPrior(prior: RunPrior): void {
  if (!Number.isFinite(prior.meanRun) || prior.meanRun < 1) {
    throw new RangeError('a run prior needs meanRun >= 1');
  }
  if (!Number.isFinite(prior.weight) || prior.weight <= 0) {
    throw new RangeError('a run prior needs weight > 0');
  }
}

/** The prior after seeing completed runs of the given lengths: the conjugate update. */
export function updateRunPrior(prior: RunPrior, lengths: readonly number[]): RunPrior {
  checkPrior(prior);
  if (lengths.length === 0) return prior;
  const weight = prior.weight + lengths.length;
  const turns = lengths.reduce((n, l) => n + l, 0);
  return { meanRun: (prior.weight * prior.meanRun + turns) / weight, weight };
}

/** One prior per tier, updated with the runs of a corpus. Keys are tiers as decimal strings. */
export function fitRunPriors(
  corpus: readonly Session[],
  tiers: readonly number[],
  prior: RunPrior = DEFAULT_RUN_PRIOR,
): Record<string, RunPrior> {
  const out: Record<string, RunPrior> = {};
  for (const tier of new Set(tiers)) {
    out[String(tier)] = updateRunPrior(
      prior,
      corpus.flatMap((s) => runLengths(s, tier)),
    );
  }
  return out;
}

/**
 * Posterior expected number of turns left in a run that has lasted `age` turns including the
 * one about to be sent (age >= 1), given the lengths of the runs that have already ended.
 */
export function posteriorRemaining(
  prior: RunPrior,
  completed: readonly number[],
  age: number,
): number {
  const p = updateRunPrior(prior, completed);
  return (p.weight * p.meanRun + Math.max(0, age - 1)) / p.weight;
}

/**
 * Turns left in the run of each turn, counting the turn itself; 0 where the tier may not run
 * the turn. This is what an estimator is trying to guess.
 */
export function remainingRunLengths(session: Session, tier: number): number[] {
  const out = new Array<number>(session.turns.length).fill(0);
  let left = 0;
  for (let t = session.turns.length - 1; t >= 0; t--) {
    left = (session.turns[t]!.minTier ?? 0) <= tier ? left + 1 : 0;
    out[t] = left;
  }
  return out;
}
