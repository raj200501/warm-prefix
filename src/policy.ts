/**
 * Online routing policies and their regret against the hindsight optimum.
 *
 * A policy picks the model for a turn from what a harness knows when it is about to send it:
 * the prompt, the cache state of every model, the minimum tier the turn needs, and what
 * happened on earlier turns. It never sees the turn's own output or anything later.
 */
import { runCost, shouldSwitch, type Rates } from './breakeven.js';
import {
  DEFAULT_RUN_PRIOR,
  expectedRemaining,
  posteriorRemaining,
  remainingRunLengths,
  type RunPrior,
  type SurvivalCurve,
} from './estimator.js';
import { InfeasibleError, modelIndexOf, prepare, Simulator } from './ledger.js';
import type { Pico } from './money.js';
import { optimalSchedule, type Constraints } from './optimal.js';
import { cumulativeTokens } from './prefix.js';
import type { Ledger, Profile, Session } from './types.js';

/** One model as a policy sees it before a turn. */
export interface ModelOption {
  id: string;
  tier: number;
  /** Whether the model may run this turn (tier policy "hard"); always true under "penalty". */
  feasible: boolean;
  /** Expected-retry surcharge this turn would carry on this model, as a fraction of its cost. */
  surcharge: number;
  /** Plain input price, micro-dollars per MTok. */
  input: number;
  /** Read, write and output prices for this turn's lifetime class. */
  rates: Rates;
  /** Size of this turn's prompt in the model's tokens. */
  promptTokens: number;
  /** Tokens of it the model would read from its cache right now. */
  warmTokens: number;
  /** When the entry it would read expires if no request refreshes it; `atMs` when cold. */
  warmUntilMs: number;
  tokenizerRatio: number;
  outputMultiplier: number;
  /** Consecutive turns, this one included, that the model has been allowed to run. */
  feasibleRun: number;
  /** Lengths of the earlier stretches of turns the model was allowed to run, oldest first. */
  pastRuns: readonly number[];
}

/** Everything a policy may use for one decision. */
export interface Decision {
  turn: number;
  atMs: number;
  minTier: number | undefined;
  /** True when this prompt dropped part of the previous one (compaction or rewind). */
  rewritten: boolean;
  /** Model that ran the previous turn; undefined on the first. */
  previous: string | undefined;
  /** Means over earlier turns: prompt growth and output in recorded tokens, start-to-start gap. */
  meanGrowthTokens: number;
  meanOutputTokens: number;
  meanIntervalMs: number;
  /** Lifetime of the cache writes of this turn. */
  ttlMs: number;
  models: ModelOption[];
}

export interface Policy {
  name: string;
  /** Returns the id of the model to run the turn on. */
  choose(decision: Decision): string;
}

/** Policies as plain data. */
export type PolicySpec =
  | { kind: 'always-frontier' }
  | { kind: 'cache-blind' }
  | { kind: 'compaction-only' }
  | { kind: 'break-even'; horizon?: number; hysteresis?: number }
  | { kind: 'break-even-survival'; curve: SurvivalCurve; hysteresis?: number }
  | {
      kind: 'break-even-bayes';
      /** Prior for every tier; the default is one run of eight turns. */
      prior?: RunPrior;
      /** Priors for single tiers, keyed by tier, for example from `fitRunPriors`. */
      tierPriors?: Record<string, RunPrior>;
      hysteresis?: number;
    };

export const POLICY_KINDS = [
  'always-frontier',
  'cache-blind',
  'compaction-only',
  'break-even',
  'break-even-survival',
  'break-even-bayes',
] as const;

const feasible = (d: Decision): ModelOption[] => {
  const list = d.models.filter((m) => m.feasible);
  if (list.length === 0) {
    throw new InfeasibleError(
      `turn ${String(d.turn)} needs tier ${String(d.minTier)} and no model has it`,
    );
  }
  return list;
};

function minBy<T>(items: readonly T[], key: (item: T) => number): T {
  let best = items[0]!;
  let bestKey = key(best);
  for (let i = 1; i < items.length; i++) {
    const k = key(items[i]!);
    if (k < bestKey) {
      best = items[i]!;
      bestKey = k;
    }
  }
  return best;
}

/** List price of the turn as if there were no cache at all. */
const listPrice = (d: Decision, m: ModelOption): number =>
  (m.input * m.promptTokens + m.rates.output * d.meanOutputTokens * m.outputMultiplier) *
  (1 + m.surcharge);

/** The most capable model, on every turn. The baseline a harness without routing runs. */
export const alwaysFrontier: Policy = {
  name: 'always-frontier',
  choose: (d) => {
    let best = d.models[0]!;
    for (const m of d.models) if (m.tier > best.tier) best = m;
    return best.id;
  },
};

/** The cheapest model allowed to run the turn, by list price. Ignores the cache entirely. */
export const cacheBlind: Policy = {
  name: 'cache-blind',
  choose: (d) => minBy(feasible(d), (m) => listPrice(d, m)).id,
};

/**
 * Changes model only where the cache is lost anyway: when the prompt was rewritten. In
 * between it keeps the model it has, moving up only when the turn requires a higher tier.
 */
export const compactionOnly: Policy = {
  name: 'compaction-only',
  choose: (d) => {
    const options = feasible(d);
    const current = options.find((m) => m.id === d.previous);
    if (current && !d.rewritten) return current.id;
    return minBy(options, (m) => listPrice(d, m)).id;
  },
};

function expectedCost(d: Decision, m: ModelOption, turns: number): number {
  return (
    runCost(
      m.rates,
      {
        promptTokens: m.promptTokens,
        warmTokens: m.warmTokens,
        growthPerTurn: d.meanGrowthTokens * m.tokenizerRatio,
        outputPerTurn: d.meanOutputTokens * m.outputMultiplier,
      },
      turns,
    ) *
    (1 + m.surcharge)
  );
}

function breakEvenChoice(
  d: Decision,
  horizon: (m: ModelOption) => number,
  hysteresis: number,
): string {
  const options = feasible(d);
  const current = options.find((m) => m.id === d.previous);
  if (!current) {
    // First turn, or the previous model may not run this one: lowest expected cost per turn.
    return minBy(options, (m) => {
      const n = Math.max(1, horizon(m));
      return expectedCost(d, m, n) / n;
    }).id;
  }
  let choice = current.id;
  let bestSavings = 0;
  for (const c of options) {
    if (c === current) continue;
    const n = Math.max(1, horizon(c));
    // Moving to a lower tier ends when a turn needs more: the session then comes back, to a
    // cache that has expired unless the stretch ends before the entry does. The entry was
    // last refreshed by an earlier request, so part of its lifetime is already gone.
    const down = c.tier < current.tier;
    const decision = shouldSwitch(
      {
        promptTokens: current.promptTokens,
        growthPerTurn: d.meanGrowthTokens * current.tokenizerRatio,
        outputPerTurn: d.meanOutputTokens * current.outputMultiplier,
        current: { rates: current.rates, warmTokens: current.warmTokens },
      },
      {
        rates: c.rates,
        warmTokens: c.warmTokens,
        tokenizerRatio: c.tokenizerRatio / current.tokenizerRatio,
        outputMultiplier: c.outputMultiplier / current.outputMultiplier,
      },
      {
        remainingTurns: n,
        hysteresis,
        returnProbability: down ? 1 : 0,
        cacheSurvives: d.atMs + n * d.meanIntervalMs < current.warmUntilMs ? 1 : 0,
      },
    );
    const savings = decision.savings - c.surcharge * decision.switchCost;
    if (decision.switch && savings > bestSavings) {
      bestSavings = savings;
      choice = c.id;
    }
  }
  return choice;
}

/**
 * Break-even rule with hysteresis: switch when the expected cost of the next `horizon` turns
 * on another model, cold start and return included, undercuts staying by more than
 * `hysteresis` times the re-warm cost. `horizon` is a fixed guess of how long a stretch lasts.
 */
export function breakEvenPolicy(horizon = 8, hysteresis = 0.25): Policy {
  return {
    name: 'break-even',
    choose: (d) => breakEvenChoice(d, () => horizon, hysteresis),
  };
}

/**
 * The same rule, with the horizon estimated per candidate from a survival curve fitted on a
 * corpus: the expected remaining length of the stretch of turns the candidate may run.
 */
export function breakEvenSurvivalPolicy(curve: SurvivalCurve, hysteresis = 0.25): Policy {
  return {
    name: 'break-even-survival',
    choose: (d) =>
      breakEvenChoice(d, (m) => expectedRemaining(curve, m.tier, m.feasibleRun), hysteresis),
  };
}

/**
 * The same rule, with the horizon from the Bayesian estimator: a prior on run lengths, updated
 * during the session with the runs that have ended and the age of the current one. It needs no
 * corpus; `tierPriors` can carry priors fitted on one.
 */
export function breakEvenBayesPolicy(
  prior: RunPrior = DEFAULT_RUN_PRIOR,
  tierPriors: Record<string, RunPrior> = {},
  hysteresis = 0.25,
): Policy {
  return {
    name: 'break-even-bayes',
    choose: (d) =>
      breakEvenChoice(
        d,
        (m) => posteriorRemaining(tierPriors[String(m.tier)] ?? prior, m.pastRuns, m.feasibleRun),
        hysteresis,
      ),
  };
}

/**
 * The same rule with the true horizon: for every candidate, the number of turns its current
 * stretch really has left in this session. No harness can run it; it shows how much of the
 * rule's regret is the horizon estimate and how much is the rule.
 */
export function breakEvenClairvoyantPolicy(session: Session, hysteresis = 0.25): Policy {
  const byTier = new Map<number, number[]>();
  const remaining = (tier: number): number[] => {
    let r = byTier.get(tier);
    if (!r) {
      r = remainingRunLengths(session, tier);
      byTier.set(tier, r);
    }
    return r;
  };
  return {
    name: 'break-even-clairvoyant',
    choose: (d) => breakEvenChoice(d, (m) => remaining(m.tier)[d.turn] ?? 1, hysteresis),
  };
}

export function makePolicy(spec: PolicySpec): Policy {
  switch (spec.kind) {
    case 'always-frontier':
      return alwaysFrontier;
    case 'cache-blind':
      return cacheBlind;
    case 'compaction-only':
      return compactionOnly;
    case 'break-even':
      return breakEvenPolicy(spec.horizon, spec.hysteresis);
    case 'break-even-survival':
      return breakEvenSurvivalPolicy(spec.curve, spec.hysteresis);
    case 'break-even-bayes':
      return breakEvenBayesPolicy(spec.prior, spec.tierPriors, spec.hysteresis);
  }
}

const isPolicy = (p: Policy | PolicySpec): p is Policy => 'choose' in p;

export interface PolicyRun {
  policy: string;
  /** Model id per turn, as the policy chose it. */
  assignment: string[];
  ledger: Ledger;
}

/** Runs a policy over a session turn by turn and prices what it chose. */
export function runPolicy(
  session: Session,
  policy: Policy | PolicySpec,
  profile: Profile,
  assumptions: Constraints = {},
): PolicyRun {
  const p = isPolicy(policy) ? policy : makePolicy(policy);
  if (assumptions.keepAlives !== undefined && assumptions.keepAlives.length > 0) {
    throw new RangeError('runPolicy does not take keep-alives; price them with reprice');
  }
  const px = prepare(session, profile, assumptions);
  const allowed = new Set(
    (assumptions.models ?? profile.models.map((m) => m.id)).map((id) =>
      modelIndexOf(px, id, assumptions.modelAliases),
    ),
  );
  const sim = new Simulator(px);
  const recorded = cumulativeTokens(px.tree, 1);
  const automatic = profile.cache.mode === 'automatic';
  const runs = px.models.map(() => 0);
  const pastRuns = px.models.map((): number[] => []);
  const assignment: string[] = [];
  let previous: string | undefined;
  let previousSegments = 0;
  let previousPrompt = 0;
  let growthSum = 0;
  let growthCount = 0;
  let outputSum = 0;
  for (let t = 0; t < session.turns.length; t++) {
    const turn = session.turns[t]!;
    const tail = px.tree.turnTail[t]!;
    const recordedPrompt = recorded[tail]!;
    const models: ModelOption[] = [];
    px.models.forEach((mm, m) => {
      if (!allowed.has(m)) return;
      const below = turn.minTier !== undefined && mm.prices.tier < turn.minTier;
      if (below && runs[m]! > 0) pastRuns[m]!.push(runs[m]!);
      runs[m] = below ? 0 : runs[m]! + 1;
      models.push({
        id: mm.prices.id,
        tier: mm.prices.tier,
        feasible: !(below && px.tierPolicy === 'hard'),
        surcharge: below && px.tierPolicy === 'penalty' ? px.penaltyPermille / 1000 : 0,
        input: mm.prices.input,
        rates: {
          read: mm.prices.cacheRead,
          write: automatic ? mm.prices.input : mm.prices.cacheWrite[px.lifetimeId[t]!]!,
          output: mm.prices.output,
        },
        promptTokens: mm.cum[tail]!,
        warmTokens: sim.quote(m).read,
        warmUntilMs: sim.warmUntil(m, tail, px.times.start[t]!),
        tokenizerRatio: mm.ratio,
        outputMultiplier: mm.outputMultiplier,
        feasibleRun: runs[m]!,
        pastRuns: pastRuns[m]!,
      });
    });
    const decision: Decision = {
      turn: t,
      atMs: px.times.start[t]!,
      minTier: turn.minTier,
      rewritten: t > 0 && turn.keep < previousSegments,
      previous,
      meanGrowthTokens: growthCount === 0 ? 0 : growthSum / growthCount,
      meanOutputTokens: t === 0 ? 0 : outputSum / t,
      meanIntervalMs: t === 0 ? 0 : (px.times.start[t]! - px.times.start[0]!) / t,
      ttlMs: px.lifetimeMs[t]!,
      models,
    };
    const id = p.choose(decision);
    const m = px.modelIndex.get(id);
    if (m === undefined || !allowed.has(m)) {
      throw new RangeError(`policy "${p.name}" chose "${id}", which is not an allowed model`);
    }
    sim.runTurn(m);
    assignment.push(id);
    previous = id;
    if (t > 0 && recordedPrompt > previousPrompt) {
      growthSum += recordedPrompt - previousPrompt;
      growthCount++;
    }
    previousPrompt = recordedPrompt;
    previousSegments = turn.keep + turn.append.length;
    outputSum += turn.outputTokens;
  }
  return { policy: p.name, assignment, ledger: sim.ledger() };
}

export interface Regret {
  policy: string;
  /** What the policy's choices cost. */
  cost: Pico;
  /** Cost of the hindsight optimum under the same assumptions. */
  optimal: Pico;
  /** cost - optimal; never negative. */
  regret: Pico;
  /** cost / optimal; 1 when both are zero. */
  ratio: number;
  switches: number;
  assignment: string[];
  optimalAssignment: string[];
}

/** Cost of a policy on a session relative to the best schedule in hindsight. */
export function regret(
  session: Session,
  policy: Policy | PolicySpec,
  profile: Profile,
  assumptions: Constraints = {},
): Regret {
  const run = runPolicy(session, policy, profile, assumptions);
  const best = optimalSchedule(session, profile, assumptions);
  const cost = run.ledger.totals.total;
  return {
    policy: run.policy,
    cost,
    optimal: best.total,
    regret: cost - best.total,
    ratio: best.total === 0 ? 1 : cost / best.total,
    switches: run.ledger.switches,
    assignment: run.assignment,
    optimalAssignment: best.assignment,
  };
}
