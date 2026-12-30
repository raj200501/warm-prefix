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
