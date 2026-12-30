/**
 * Keep-alive scheduling: whether to keep a cached prefix alive across an idle gap.
 *
 * After a request the prefix stays cached for one lifetime. A ping shortly before it would
 * expire re-reads the prefix and restarts the lifetime; letting it expire makes the next
 * request write the prefix again. With
 *
 *   r = cost of one ping        = read * W + output * pingOutputTokens
 *   B = cost of a miss          = (write - read) * W
 *
 * a gap that needs n pings to bridge costs min(n * r, B) in hindsight. Not knowing the gap,
 * this is the rent-or-buy (ski rental) problem: every ping is rent, the miss is the purchase.
 * docs/THEORY.md derives the bounds used here.
 */
import type { Rates } from './breakeven.js';
import { Rng } from './rng.js';

export type GapModel =
  | { kind: 'fixed'; gapMs: number }
  | { kind: 'exponential'; meanMs: number }
  | { kind: 'lognormal'; medianMs: number; sigma: number }
  | { kind: 'pareto'; minMs: number; alpha: number }
  | { kind: 'empirical'; samplesMs: readonly number[] }
  /** Nothing is known about the gap: plan for the worst case. */
  | { kind: 'unknown' };

export interface KeepAliveState {
  /** Rates of the model whose cache is at stake; `write` is the price of writing the prefix again. */
  rates: Rates;
  /** Tokens of the prefix that is cached after the last request. */
  warmTokens: number;
  /** Lifetime of that entry, in milliseconds. */
  ttlMs: number;
  /** Output tokens billed per ping. Default 1. */
  pingOutputTokens?: number;
  /** Each ping is sent this long before the entry would expire. Default 5 s, at most ttl / 10. */
  marginMs?: number;
  /** Upper bound on the pings of one gap. Default 1,000. */
  maxPings?: number;
}

export type KeepAliveRule = 'offline' | 'bayes' | 'rent-or-buy' | 'randomized';

export interface KeepAlivePlan {
  rule: KeepAliveRule;
  /** Pings to send, at most, while the gap lasts. 0 means: let the entry expire. */
  pings: number;
  /** Times of those pings, in milliseconds after the last request. */
  scheduleMs: number[];
  /** Cost of one ping and of one miss, in picodollars. */
  pingCost: number;
  missCost: number;
  /** Expected cost of the plan under the gap model; the exact cost for a fixed gap. */
  expectedCost?: number;
  /** Worst-case ratio to the hindsight optimum that the rule guarantees. */
  competitiveRatio?: number;
  /** randomized rule: probability of each ping limit 0..K the limit was drawn from. */
  distribution?: number[];
}

export interface Economics {
  pingCost: number;
  missCost: number;
  ttlMs: number;
  /** Time between pings: ttl minus the safety margin. */
  intervalMs: number;
  maxPings: number;
}

export function economics(state: KeepAliveState): Economics {
  const ttlMs = Math.round(state.ttlMs);
  if (!(ttlMs >= 2)) throw new RangeError('ttlMs must be at least 2 ms');
  // Whole milliseconds, and at least one before expiry: at the expiry instant the entry is gone.
  const margin = Math.max(1, Math.min(Math.round(state.marginMs ?? 5_000), Math.floor(ttlMs / 10)));
  return {
    pingCost:
      state.rates.read * state.warmTokens + state.rates.output * (state.pingOutputTokens ?? 1),
    missCost: (state.rates.write - state.rates.read) * state.warmTokens,
    ttlMs,
    intervalMs: ttlMs - margin,
    maxPings: state.maxPings ?? 1_000,
  };
}

/** Fewest pings that keep the entry alive until a request `gapMs` after the last one. */
export function pingsNeeded(e: Economics, gapMs: number): number {
  return gapMs < e.ttlMs ? 0 : Math.floor((gapMs - e.ttlMs) / e.intervalMs) + 1;
}

/** Pings whose send time (i * interval, i = 1, 2, ...) falls before the gap ends. */
export function pingsBefore(e: Economics, gapMs: number): number {
  return Math.max(0, Math.ceil(gapMs / e.intervalMs) - 1);
}

/** Time until the entry expires when `pings` pings have been sent. */
export function coverageMs(e: Economics, pings: number): number {
  return e.ttlMs + pings * e.intervalMs;
}

/**
 * Cost, for a gap of `gapMs`, of pinging on the timetable at most `limit` times. A request
 * that arrives in the safety margin after a ping went out finds that ping already paid for.
 */
export function limitCost(e: Economics, limit: number, gapMs: number): number {
  const sent = Math.min(limit, pingsBefore(e, gapMs));
  return sent * e.pingCost + (gapMs < coverageMs(e, sent) ? 0 : e.missCost);
}

/** Cost of the best plan for a gap known in advance: bridge it or let it go. */
export function offlineCost(e: Economics, gapMs: number): number {
  const need = pingsNeeded(e, gapMs);
  return need <= e.maxPings ? Math.min(need * e.pingCost, e.missCost) : e.missCost;
}

/**
 * Deterministic rent-or-buy. Pinging at most j times costs, in the worst case (a gap that
 * ends just after the j-th ping has run out), (j * r + B) / min((j + 1) * r, B) times the
 * hindsight optimum. That is smallest at j = ceil(B / r) - 1 or one less; the better of the
 * two is used, and its ratio is below 2 (2 - r / B when r divides B).
 *
 * For every gap, cost <= ratio * optimum + r. The additive r is the one ping that a request
 * arriving inside the safety margin makes redundant; outside the margin it is not needed.
 */
export function rentOrBuyLimit(e: Economics): { limit: number; ratio: number } {
  if (e.pingCost <= 0) return { limit: e.missCost > 0 ? e.maxPings : 0, ratio: 1 };
  if (e.missCost <= e.pingCost) return { limit: 0, ratio: 1 };
  const worst = (j: number): number =>
    (j * e.pingCost + e.missCost) / Math.min((j + 1) * e.pingCost, e.missCost);
  const k = Math.ceil(e.missCost / e.pingCost) - 1;
  let limit = k;
  if (k >= 1 && worst(k - 1) < worst(k)) limit = k - 1;
  limit = Math.min(limit, e.maxPings);
  return { limit, ratio: worst(limit) };
}

/**
 * Randomized rent-or-buy: draw the ping limit j from a distribution over 0..K chosen so that
 * the expected cost is the same multiple c of the hindsight optimum for every gap. With
 * b = B / r and K = ceil(b) - 1, c = 1 / (1 - (K / b) * (1 - 1 / b)^K), which is at most
 * e / (e - 1) = 1.582 and reaches it as b grows.
 */
export function randomizedLimits(e: Economics): { probabilities: number[]; ratio: number } {
  if (e.missCost <= e.pingCost || e.pingCost <= 0) {
    const { limit } = rentOrBuyLimit(e);
    const probabilities = Array<number>(limit + 1).fill(0);
    probabilities[limit] = 1;
    return { probabilities, ratio: 1 };
  }
  if (Math.ceil(e.missCost / e.pingCost) - 1 > e.maxPings) {
    throw new RangeError('miss cost / ping cost exceeds maxPings; raise maxPings');
  }
  const b = e.missCost / e.pingCost;
  const k = Math.ceil(b) - 1;
  const q = Array<number>(k + 1).fill(0);
  q[k] = (b - k) / b;
  let above = q[k]!;
  for (let n = k - 1; n >= 0; n--) {
    q[n] = (1 - above) / b;
    above += q[n]!;
  }
  return { probabilities: q.map((v) => v / above), ratio: 1 / above };
}

/** Complementary error function, fractional error below 1.2e-7 (Numerical Recipes erfcc). */
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const poly =
    -z * z -
    1.26551223 +
    t *
      (1.00002368 +
        t *
          (0.37409196 +
            t *
              (0.09678418 +
                t *
                  (-0.18628806 +
                    t *
                      (0.27886807 +
                        t *
                          (-1.13520398 +
                            t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))));
  const r = t * Math.exp(poly);
  return x >= 0 ? r : 2 - r;
}

/** P(gap >= x) under a gap model, or P(gap > x) with `strict`. */
export function gapSurvival(model: GapModel, x: number, strict = false): number {
  switch (model.kind) {
    case 'fixed':
      return (strict ? model.gapMs > x : model.gapMs >= x) ? 1 : 0;
    case 'exponential':
      return x <= 0 ? 1 : Math.exp(-x / model.meanMs);
    case 'lognormal':
      return x <= 0 ? 1 : 0.5 * erfc(Math.log(x / model.medianMs) / (model.sigma * Math.SQRT2));
    case 'pareto':
      return x <= model.minMs ? 1 : Math.pow(model.minMs / x, model.alpha);
    case 'empirical': {
      if (model.samplesMs.length === 0) throw new RangeError('empirical gap model has no samples');
      let n = 0;
      for (const s of model.samplesMs) if (strict ? s > x : s >= x) n++;
      return n / model.samplesMs.length;
    }
    case 'unknown':
      throw new RangeError('an unknown gap has no distribution');
  }
}

/** Draws one gap from a gap model. */
export function sampleGap(model: GapModel, rng: Rng): number {
  switch (model.kind) {
    case 'fixed':
      return model.gapMs;
    case 'exponential':
      return rng.exponential(model.meanMs);
    case 'lognormal':
      return rng.logNormal(model.medianMs, model.sigma);
    case 'pareto':
      return rng.pareto(model.minMs, model.alpha);
    case 'empirical':
      if (model.samplesMs.length === 0) throw new RangeError('empirical gap model has no samples');
      return rng.pick(model.samplesMs);
    case 'unknown':
      throw new RangeError('an unknown gap cannot be sampled');
  }
}

/**
 * Expected cost of pinging at most `limit` times: ping i is sent when the gap outlasts
 * i * interval, and the entry is missed when the gap outlasts the coverage of `limit` pings.
 */
export function expectedLimitCost(e: Economics, limit: number, model: GapModel): number {
  let cost = 0;
  for (let i = 1; i <= limit; i++) {
    cost += e.pingCost * gapSurvival(model, i * e.intervalMs, true);
  }
  return cost + e.missCost * gapSurvival(model, coverageMs(e, limit));
}

/**
 * Bayes-optimal stopping for a known gap distribution. The only thing learnt while waiting is
 * that the gap has not ended, and a skipped ping cannot be made up for, so every policy is
 * "ping at most j times"; the best j is found by evaluating all of them up to maxPings.
 */
export function bayesLimit(e: Economics, model: GapModel): { limit: number; expectedCost: number } {
  let best = 0;
  let bestCost = e.missCost * gapSurvival(model, coverageMs(e, 0));
  let rent = 0;
  for (let j = 1; j <= e.maxPings; j++) {
    const sent = gapSurvival(model, j * e.intervalMs, true);
    if (sent === 0) break; // no gap is this long: further pings are never sent
    rent += e.pingCost * sent;
    const cost = rent + e.missCost * gapSurvival(model, coverageMs(e, j));
    if (cost < bestCost) {
      best = j;
      bestCost = cost;
    }
  }
  return { limit: best, expectedCost: bestCost };
}

function schedule(e: Economics, pings: number): number[] {
  return Array.from({ length: pings }, (_, i) => (i + 1) * e.intervalMs);
}

export interface KeepAliveOptions {
  /** Force a rule. Default: offline for a fixed gap, rent-or-buy for an unknown one, else bayes. */
  rule?: KeepAliveRule;
  /** randomized rule: a number in [0, 1) that selects the ping limit. Default: seeded draw. */
  random?: number;
}

/**
 * Plans the keep-alive pings for the idle gap that follows a request.
 *
 *  - fixed gap:     the hindsight optimum, bridge the gap or let it go;
 *  - distribution:  the Bayes-optimal ping limit;
 *  - unknown:       deterministic rent-or-buy with its worst-case guarantee, or with
 *                   `rule: 'randomized'` the randomized variant.
 */
export function keepAlivePlan(
  state: KeepAliveState,
  gapModel: GapModel,
  options: KeepAliveOptions = {},
): KeepAlivePlan {
  const e = economics(state);
  const rule: KeepAliveRule =
    options.rule ??
    (gapModel.kind === 'fixed' ? 'offline' : gapModel.kind === 'unknown' ? 'rent-or-buy' : 'bayes');
  const base = { rule, pingCost: e.pingCost, missCost: e.missCost };
  const known = gapModel.kind !== 'unknown';
  switch (rule) {
    case 'offline': {
      if (gapModel.kind !== 'fixed') throw new RangeError('the offline rule needs a fixed gap');
      const need = pingsNeeded(e, gapModel.gapMs);
      const pings = need <= e.maxPings && need * e.pingCost < e.missCost ? need : 0;
      return {
        ...base,
        pings,
        scheduleMs: schedule(e, pings),
        expectedCost: limitCost(e, pings, gapModel.gapMs),
        competitiveRatio: 1,
      };
    }
    case 'bayes': {
      if (!known) throw new RangeError('the bayes rule needs a gap distribution');
      const { limit, expectedCost } = bayesLimit(e, gapModel);
      return { ...base, pings: limit, scheduleMs: schedule(e, limit), expectedCost };
    }
    case 'rent-or-buy': {
      const { limit, ratio } = rentOrBuyLimit(e);
      return {
        ...base,
        pings: limit,
        scheduleMs: schedule(e, limit),
        competitiveRatio: ratio,
        ...(known ? { expectedCost: expectedLimitCost(e, limit, gapModel) } : {}),
      };
    }
    case 'randomized': {
      const { probabilities, ratio } = randomizedLimits(e);
      const u = options.random ?? new Rng(0x5eed).next();
      let limit = probabilities.length - 1;
      let acc = 0;
      for (let j = 0; j < probabilities.length; j++) {
        acc += probabilities[j]!;
        if (u < acc) {
          limit = j;
          break;
        }
      }
      let expectedCost: number | undefined;
      if (known) {
        expectedCost = 0;
        probabilities.forEach((p, j) => {
          if (p > 0) expectedCost! += p * expectedLimitCost(e, j, gapModel);
        });
      }
      return {
        ...base,
        pings: limit,
        scheduleMs: schedule(e, limit),
        competitiveRatio: ratio,
        distribution: probabilities,
        ...(expectedCost === undefined ? {} : { expectedCost }),
      };
    }
  }
}

/* ---------------------------------------------------------- lifetime class */

export interface LifetimeOption {
  id: string;
  ttlMs: number;
  /** Write price of this class, in micro-dollars per MTok. */
  write: number;
}

export interface LifetimeState {
  /** Read and output price of the model. */
  read: number;
  output: number;
  classes: readonly LifetimeOption[];
  /** Tokens the request writes now, at the price of the class it picks. */
  writeTokens: number;
  /** Tokens cached after the request; what a miss would write again. */
  warmTokens: number;
  pingOutputTokens?: number;
  marginMs?: number;
  maxPings?: number;
}

export interface LifetimeAlternative {
  lifetime: string;
  /** Write cost now plus the expected cost of the gap under the best ping limit. */
  expectedCost: number;
  writeCost: number;
  plan: KeepAlivePlan;
}

export interface LifetimeChoice extends LifetimeAlternative {
  alternatives: LifetimeAlternative[];
}

/**
 * Chooses the lifetime class of a cache write from the distribution of the gap that follows.
 * A longer class costs more for the tokens written now and saves pings or a miss later; each
 * class is priced with its own Bayes-optimal ping limit and the cheapest wins.
 */
export function chooseLifetime(state: LifetimeState, gapModel: GapModel): LifetimeChoice {
  if (state.classes.length === 0) throw new RangeError('no lifetime classes to choose from');
  if (gapModel.kind === 'unknown') {
    throw new RangeError('choosing a lifetime class needs a gap distribution');
  }
  const alternatives = state.classes.map((c): LifetimeAlternative => {
    const keep: KeepAliveState = {
      rates: { read: state.read, write: c.write, output: state.output },
      warmTokens: state.warmTokens,
      ttlMs: c.ttlMs,
      ...(state.pingOutputTokens === undefined ? {} : { pingOutputTokens: state.pingOutputTokens }),
      ...(state.marginMs === undefined ? {} : { marginMs: state.marginMs }),
      ...(state.maxPings === undefined ? {} : { maxPings: state.maxPings }),
    };
    const plan = keepAlivePlan(keep, gapModel, gapModel.kind === 'fixed' ? {} : { rule: 'bayes' });
    const writeCost = c.write * state.writeTokens;
    return { lifetime: c.id, writeCost, expectedCost: writeCost + (plan.expectedCost ?? 0), plan };
  });
  let best = alternatives[0]!;
  for (const a of alternatives) if (a.expectedCost < best.expectedCost) best = a;
  return { ...best, alternatives };
}
