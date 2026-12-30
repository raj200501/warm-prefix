/**
 * Break-even analysis: closed forms, each with a numeric fallback, for three decisions.
 *
 *  - switch:      how many remaining turns until moving to another model has paid for the
 *                 cold cache it starts with;
 *  - compaction:  how many turns until rewriting the history to a summary has paid for the
 *                 summary and its re-warm;
 *  - fork / spec: from how many child turns on a written brief beats forking the parent's
 *                 prompt into a subagent.
 *
 * All three reduce to "smallest integer N >= 1 with a*N^2 + b*N + c > 0". The derivations are
 * in docs/THEORY.md; test/breakeven.test.ts checks every form against the simulator.
 *
 * Costs here are plain numbers in picodollars. They are exact integers for integer inputs and
 * integer N; expected values (fractional N, fractional growth) are evaluated as given.
 */
import type { CacheSemantics, ModelPrices } from './types.js';

/** Per-token prices of one model for one lifetime class, in micro-dollars per MTok. */
export interface Rates {
  read: number;
  /** Price of a prompt token that is not read from the cache. */
  write: number;
  output: number;
}

/**
 * Rates of a model under a profile's cache rules. With explicit breakpoints an uncached token
 * is written at the write price of the lifetime class; with automatic caching it is plain
 * input.
 */
export function ratesOf(model: ModelPrices, cache: CacheSemantics, lifetime?: string): Rates {
  const id = lifetime ?? cache.defaultLifetime;
  const write = cache.mode === 'automatic' ? model.input : model.cacheWrite[id];
  if (write === undefined)
    throw new RangeError(`model "${model.id}" has no price for lifetime "${id}"`);
  return { read: model.cacheRead, write, output: model.output };
}

/** A run of consecutive turns on one model with a steadily growing prompt. */
export interface Run {
  /** Tokens of the first prompt of the run. */
  promptTokens: number;
  /** How many of them are already cached on this model. */
  warmTokens: number;
  /** New prompt tokens added by each later turn. */
  growthPerTurn: number;
  outputPerTurn: number;
}

/** Coefficients of cost(N) = a*N^2 + b*N + c, valid for N >= 1. */
export interface Quadratic {
  a: number;
  b: number;
  c: number;
}

/**
 * Cost polynomial of a run. Turn 0 reads the warm part and writes the rest; turn i >= 1 reads
 * the previous prompt (P + (i-1)g) and writes g new tokens; every turn pays its output.
 */
export function runPolynomial(r: Rates, run: Run): Quadratic {
  const first = r.read * run.warmTokens + r.write * (run.promptTokens - run.warmTokens);
  const output = r.output * run.outputPerTurn;
  const later = r.read * run.promptTokens + r.write * run.growthPerTurn;
  const drift = r.read * run.growthPerTurn;
  return { a: drift / 2, b: output + later - (3 * drift) / 2, c: first - later + drift };
}

/** Cost of `turns` turns of a run, in picodollars; 0 for turns <= 0. */
export function runCost(r: Rates, run: Run, turns: number): number {
  if (turns <= 0) return 0;
  const q = runPolynomial(r, run);
  return q.a * turns * turns + q.b * turns + q.c;
}

export interface BreakEven {
  /**
   * Smallest integer N >= 1 at which the decision pays; null if it never does, or not before
   * 2^53 turns (closed form) or the search limit (numeric).
   */
  turns: number | null;
  method: 'closed-form' | 'numeric';
}

export interface BreakEvenOptions {
  /** Search N = 1, 2, ... instead of solving the quadratic. */
  numeric?: boolean;
  /** Upper end of the numeric search. Default 1,000,000. */
  limit?: number;
}

const evaluate = (q: Quadratic, n: number): number => q.a * n * n + q.b * n + q.c;

/** Numeric fallback: first integer N in [1, limit] with f(N) > 0. */
export function firstPositiveNumeric(f: (n: number) => number, limit = 1_000_000): number | null {
  for (let n = 1; n <= limit; n++) if (f(n) > 0) return n;
  return null;
}

/**
 * Smallest integer N >= 1 with a*N^2 + b*N + c > 0, from the roots of the quadratic. The
 * floating-point root is only a starting point: the answer is settled by evaluating the
 * polynomial around it, so it is exact whenever the polynomial evaluates exactly.
 *
 * The integers around the root are stepped through one at a time, which is possible only
 * below 2^53. A break-even at or beyond 2^53 turns is reported as never (null), and so is a
 * polynomial with a coefficient that is not a number.
 */
export function firstPositive(q: Quadratic): number | null {
  if (evaluate(q, 1) > 0) return 1;
  let guess: number;
  let last = Infinity;
  if (q.a === 0) {
    if (q.b <= 0) return null;
    guess = -q.c / q.b;
  } else {
    const disc = q.b * q.b - 4 * q.a * q.c;
    // Concave with no real roots: never positive.
    if (q.a < 0 && disc <= 0) return null;
    const root = Math.sqrt(Math.max(disc, 0));
    // Convex: positive beyond the larger root. Concave: positive between the two roots.
    // Each root is taken in the form that does not subtract two nearly equal numbers.
    guess = q.b > 0 ? (2 * q.c) / (-q.b - root) : (-q.b + root) / (2 * q.a);
    if (q.a < 0) last = q.b < 0 ? (2 * q.c) / (-q.b + root) : (-q.b - root) / (2 * q.a);
  }
  if (!(guess < Number.MAX_SAFE_INTEGER)) return null;
  let n = Math.max(2, Math.floor(guess) + 1);
  while (n > 2 && evaluate(q, n - 1) > 0) n--;
  while (evaluate(q, n) <= 0) {
    n++;
    if (n > last + 1 || n >= Number.MAX_SAFE_INTEGER) return null;
  }
  return n;
}

function solve(q: Quadratic, options: BreakEvenOptions): BreakEven {
  return options.numeric === true
    ? { turns: firstPositiveNumeric((n) => evaluate(q, n), options.limit), method: 'numeric' }
    : { turns: firstPositive(q), method: 'closed-form' };
}

/* ------------------------------------------------------------------ switch */

export interface SwitchState {
  /** Tokens of the prompt about to be sent. */
  promptTokens: number;
  growthPerTurn: number;
  outputPerTurn: number;
  current: { rates: Rates; warmTokens: number };
}

export interface SwitchCandidate {
  rates: Rates;
  /** Tokens of this prompt still cached on the candidate, 0 when it is cold. */
  warmTokens: number;
  /** Candidate tokens per recorded prompt token (default 1). */
  tokenizerRatio?: number;
  /** Candidate output tokens per recorded output token (default 1). */
  outputMultiplier?: number;
}

export interface SwitchEstimate {
  /** Expected number of turns left, including the one about to be sent. */
  remainingTurns: number;
  /** Extra margin: switch only if savings exceed hysteresis * rewarmCost. Default 0. */
  hysteresis?: number;
  /** Probability that the session comes back to the current model after these turns. Default 0. */
  returnProbability?: number;
  /** Probability that the current model's cache is still alive when it comes back. Default 0. */
  cacheSurvives?: number;
}

export interface SwitchDecision {
  switch: boolean;
  /** Expected cost of the remaining turns on the current model. */
  stayCost: number;
  /** Expected cost of the remaining turns on the candidate, including its cold start. */
  switchCost: number;
  /** Expected extra cost of the first turn back on the current model; part of switchCost. */
  returnCost: number;
  /** stayCost - switchCost. */
  savings: number;
  /** What the candidate's first turn costs beyond a turn on a cache as warm as the current one. */
  rewarmCost: number;
  /** Smallest number of remaining turns at which switching is cheaper; null if never, or not before 2^53. */
  breakEvenTurns: number | null;
}

function candidateRun(state: SwitchState, c: SwitchCandidate): Run {
  const ratio = c.tokenizerRatio ?? 1;
  return {
    promptTokens: state.promptTokens * ratio,
    warmTokens: c.warmTokens,
    growthPerTurn: state.growthPerTurn * ratio,
    outputPerTurn: state.outputPerTurn * (c.outputMultiplier ?? 1),
  };
}

function switchDifference(state: SwitchState, c: SwitchCandidate): Quadratic {
  const stay = runPolynomial(state.current.rates, {
    promptTokens: state.promptTokens,
    warmTokens: state.current.warmTokens,
    growthPerTurn: state.growthPerTurn,
    outputPerTurn: state.outputPerTurn,
  });
  const go = runPolynomial(c.rates, candidateRun(state, c));
  return { a: stay.a - go.a, b: stay.b - go.b, c: stay.c - go.c };
}

/** Smallest number of remaining turns at which switching to the candidate is cheaper. */
export function switchBreakEven(
  state: SwitchState,
  candidate: SwitchCandidate,
  options: BreakEvenOptions = {},
): BreakEven {
  return solve(switchDifference(state, candidate), options);
}

/**
 * Should the harness move to `candidate` for the turn it is about to send? Compares the
 * expected cost of the remaining turns on both models. The candidate starts with whatever part
 * of the prompt it still has cached and pays the write price for the rest. If the session is
 * expected to come back, the first turn back re-writes what the current model's cache has
 * missed in the meantime: (write - read) of the current model on everything sent while away,
 * and on the prefix that was warm before leaving when that has expired by then.
 */
export function shouldSwitch(
  state: SwitchState,
  candidate: SwitchCandidate,
  estimate: SwitchEstimate,
): SwitchDecision {
  const n = Math.max(1, estimate.remainingTurns);
  const cur = state.current.rates;
  const stayCost = runCost(
    cur,
    {
      promptTokens: state.promptTokens,
      warmTokens: state.current.warmTokens,
      growthPerTurn: state.growthPerTurn,
      outputPerTurn: state.outputPerTurn,
    },
    n,
  );
  // Staying would have left the whole previous prompt cached; coming back finds at most the
  // prefix that was warm before leaving.
  const lost =
    state.promptTokens +
    (n - 1) * state.growthPerTurn -
    (estimate.cacheSurvives ?? 0) * state.current.warmTokens;
  const returnCost = (estimate.returnProbability ?? 0) * (cur.write - cur.read) * lost;
  const switchCost = runCost(candidate.rates, candidateRun(state, candidate), n) + returnCost;
  const ratio = candidate.tokenizerRatio ?? 1;
  const colder = Math.max(0, state.current.warmTokens * ratio - candidate.warmTokens);
  const rewarmCost = (candidate.rates.write - candidate.rates.read) * colder;
  const savings = stayCost - switchCost;
  return {
    switch: savings > (estimate.hysteresis ?? 0) * rewarmCost,
    stayCost,
    switchCost,
    returnCost,
    savings,
    rewarmCost,
    breakEvenTurns: switchBreakEven(state, candidate).turns,
  };
}

/* -------------------------------------------------------------- compaction */

export interface CompactionState {
  rates: Rates;
  /** Tokens of the current prompt, all cached. */
  promptTokens: number;
  /** Leading system/tools tokens that survive the rewrite. */
  stableTokens: number;
  /** Tokens of the summary that replaces the history. */
  summaryTokens: number;
  /** Tokens of the instruction appended to the summarisation request. Default 0. */
  instructionTokens?: number;
  /**
   * Rates of the model that writes the summary when it is not the session's model. That model
   * has no cache for the transcript and pays its write price for all of it.
   */
  summarizer?: Rates;
}

export interface CompactionBreakEven extends BreakEven {
  /** Cost of compacting now, net of what the next turn saves by itself. */
  oneTimeCost: number;
  /** Saved by every later turn: the removed tokens are no longer read. */
  savingPerTurn: number;
}

/** One-time cost and per-turn saving of compacting now. */
export function compactionTerms(s: CompactionState): {
  oneTimeCost: number;
  savingPerTurn: number;
} {
  const history = s.promptTokens - s.stableTokens;
  const q = s.instructionTokens ?? 0;
  const call = s.summarizer
    ? s.summarizer.write * (s.promptTokens + q) + s.summarizer.output * s.summaryTokens
    : s.rates.read * s.promptTokens + s.rates.write * q + s.rates.output * s.summaryTokens;
  return {
    oneTimeCost: call + s.rates.write * s.summaryTokens - s.rates.read * history,
    savingPerTurn: s.rates.read * (history - s.summaryTokens),
  };
}

/**
 * Smallest number N of turns after a compaction at which it has paid for itself:
 * (N - 1) * savingPerTurn > oneTimeCost. Growth and output per turn cancel out.
 */
export function compactionBreakEven(
  s: CompactionState,
  options: BreakEvenOptions = {},
): CompactionBreakEven {
  const terms = compactionTerms(s);
  return { ...solve(compactionDifference(terms), options), ...terms };
}

function compactionDifference(terms: { oneTimeCost: number; savingPerTurn: number }): Quadratic {
  return { a: 0, b: terms.savingPerTurn, c: -terms.savingPerTurn - terms.oneTimeCost };
}

/* ------------------------------------------------------------ fork or spec */

export interface SpawnState {
  /** Rates of the parent's model. A fork runs on it, because that is where the cache is. */
  parent: Rates;
  /** Rates of the model a spec child runs on. */
  child: Rates;
  /** Parent prompt tokens the fork inherits, all cached. */
  parentPromptTokens: number;
  /** Tokens of the task instruction appended for a fork. */
  taskTokens: number;
  /** Tokens of the brief the parent writes for a spec child (parent output, then child input). */
  specTokens: number;
  /** System and tools tokens of a spec child. */
  childSystemTokens: number;
  /** Whether those are already cached on the child's model, e.g. from an earlier worker. */
  childSystemWarm: boolean;
  growthPerTurn: number;
  outputPerTurn: number;
}

/** Cost of a forked child that runs `turns` turns. */
export function forkCost(s: SpawnState, turns: number): number {
  return runCost(s.parent, forkRun(s), turns);
}

/** Cost of a spec child that runs `turns` turns, including the parent writing the brief. */
export function specCost(s: SpawnState, turns: number): number {
  return s.parent.output * s.specTokens + runCost(s.child, specRun(s), turns);
}

function forkRun(s: SpawnState): Run {
  return {
    promptTokens: s.parentPromptTokens + s.taskTokens,
    warmTokens: s.parentPromptTokens,
    growthPerTurn: s.growthPerTurn,
    outputPerTurn: s.outputPerTurn,
  };
}

function specRun(s: SpawnState): Run {
  return {
    promptTokens: s.childSystemTokens + s.specTokens,
    warmTokens: s.childSystemWarm ? s.childSystemTokens : 0,
    growthPerTurn: s.growthPerTurn,
    outputPerTurn: s.outputPerTurn,
  };
}

/**
 * Smallest number of child turns at which a spec child is cheaper than a fork. A fork is
 * usually cheaper for a short child (no brief to write, the prefix is warm) and dearer for a
 * long one (the whole parent prompt is re-read on every turn).
 */
export function forkSpecBreakEven(s: SpawnState, options: BreakEvenOptions = {}): BreakEven {
  return solve(forkSpecDifference(s), options);
}

function forkSpecDifference(s: SpawnState): Quadratic {
  const fork = runPolynomial(s.parent, forkRun(s));
  const spec = runPolynomial(s.child, specRun(s));
  return {
    a: fork.a - spec.a,
    b: fork.b - spec.b,
    c: fork.c - spec.c - s.parent.output * s.specTokens,
  };
}

/** One entry point for the three break-even questions. */
export type BreakEvenQuestion =
  | { kind: 'switch'; state: SwitchState; candidate: SwitchCandidate }
  | { kind: 'compaction'; state: CompactionState }
  | { kind: 'fork-spec'; state: SpawnState };

export function breakEven(question: BreakEvenQuestion, options: BreakEvenOptions = {}): BreakEven {
  switch (question.kind) {
    case 'switch':
      return switchBreakEven(question.state, question.candidate, options);
    case 'compaction':
      return compactionBreakEven(question.state, options);
    case 'fork-spec':
      return forkSpecBreakEven(question.state, options);
  }
}

/**
 * Whether the decision of a break-even question has paid for itself after `turns` turns: the
 * switch is cheaper than staying, the compaction has earned back its cost, the worker on a
 * brief is cheaper than the fork.
 *
 * This is the sign of the cost difference whose first positive turn `breakEven` reports, so the
 * two agree at every horizon. Comparing the two costs themselves gives the same answer while
 * both are exact; past that each is rounded on its own and two costs a few picodollars apart
 * can come out as the same number.
 */
export function pays(question: BreakEvenQuestion, turns: number): boolean {
  return evaluate(difference(question), turns) > 0;
}

function difference(question: BreakEvenQuestion): Quadratic {
  switch (question.kind) {
    case 'switch':
      return switchDifference(question.state, question.candidate);
    case 'compaction':
      return compactionDifference(compactionTerms(question.state));
    case 'fork-spec':
      return forkSpecDifference(question.state);
  }
}
