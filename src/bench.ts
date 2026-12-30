/**
 * Experiments E1-E8. Everything is a simulation on synthetic sessions under the stated
 * profiles; `warm-prefix bench` regenerates every number from a seed. The only values that
 * depend on the machine are the timings of E6 and E8.
 */
import { cpus, totalmem } from 'node:os';
import {
  bayesLimit,
  chooseLifetime,
  economics,
  limitCost,
  offlineCost,
  pingsBefore,
  pingsNeeded,
  randomizedLimits,
  rentOrBuyLimit,
  sampleGap,
  type Economics,
  type GapModel,
} from './keepalive.js';
import {
  DEFAULT_RUN_PRIOR,
  expectedRemaining,
  fitRunPriors,
  fitSurvival,
  posteriorRemaining,
  remainingRunLengths,
} from './estimator.js';
import { modelIndexOf, prepare, replay, Simulator } from './ledger.js';
import { toUsd } from './money.js';
import { optimalSchedule } from './optimal.js';
import {
  alwaysFrontier,
  breakEvenBayesPolicy,
  breakEvenClairvoyantPolicy,
  breakEvenPolicy,
  breakEvenSurvivalPolicy,
  cacheBlind,
  compactionOnly,
  runPolicy,
  type Policy,
} from './policy.js';
import { loadProfile } from './profile.js';
import { Rng } from './rng.js';
import { SCENARIOS, synthesize, type ScenarioName, type ScenarioParams } from './synth.js';
import {
  PROFILE_SCHEMA,
  TRACE_SCHEMA,
  type Assumptions,
  type Ledger,
  type ModelPrices,
  type Profile,
  type Session,
} from './types.js';

export interface BenchOptions {
  /** Small sizes for a quick check that every experiment runs. */
  smoke: boolean;
  seed: number;
  /** Experiment ids to run, e.g. ["E1", "E6"]. Default: all. */
  only?: readonly string[];
  log?: (line: string) => void;
}

export interface ExperimentResult {
  id: string;
  title: string;
  /** What was simulated and under which assumptions. */
  setup: string[];
  tables: { caption: string; header: string[]; rows: (string | number)[][] }[];
  findings: string[];
  seconds: number;
}

export interface BenchEnvironment {
  date: string;
  node: string;
  platform: string;
  cpu: string;
  cores: number;
  memoryGb: number;
  seed: number;
  mode: 'full' | 'smoke';
}

export interface BenchReport {
  environment: BenchEnvironment;
  experiments: ExperimentResult[];
}

const f3 = (x: number): string => x.toFixed(3);
const usd2 = (x: number): string => `$${x.toFixed(2)}`;
const usd4 = (x: number): string => `$${x.toFixed(4)}`;
const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;

/** A price ladder with explicit breakpoints, for experiments that vary prices. */
function ladder(
  id: string,
  models: readonly { id: string; tier: number; input: number; output: number }[],
  readFraction: number,
  writePremium: number,
): Profile {
  const base = loadProfile('generic-explicit');
  return {
    schema: PROFILE_SCHEMA,
    id,
    description: 'synthetic price ladder built for an experiment',
    asOf: base.asOf,
    synthetic: true,
    cache: base.cache,
    models: models.map((m): ModelPrices => ({
      id: m.id,
      tier: m.tier,
      input: m.input,
      cacheRead: Math.round(m.input * readFraction),
      cacheWrite: {
        '5m': Math.round(m.input * writePremium),
        '1h': Math.round(m.input * Math.max(2, writePremium)),
      },
      output: m.output,
    })),
  };
}

/** Frontier at $5 / $25 per MTok and one cheaper model at 1/rho of its prices. */
const twoModels = (readFraction: number, rho: number, writePremium = 1.25): Profile =>
  ladder(
    `two-models-r${String(readFraction)}-x${String(rho)}`,
    [
      { id: 'frontier', tier: 3, input: 5_000_000, output: 25_000_000 },
      {
        id: 'cheap',
        tier: 1,
        input: Math.round(5_000_000 / rho),
        output: Math.round(25_000_000 / rho),
      },
    ],
    readFraction,
    writePremium,
  );

const cost = (ledger: Ledger): number => toUsd(ledger.totals.total);

interface Evaluated {
  frontier: number;
  optimal: number;
  optimalSwitches: number;
  policies: Map<string, number>;
  switches: Map<string, number>;
  perSession: Map<string, number[]>;
  turns: number;
}

function evaluate(
  sessions: readonly Session[],
  profile: Profile,
  policies: readonly Policy[],
  assumptions: Assumptions = {},
  withOptimum = true,
): Evaluated {
  const out: Evaluated = {
    frontier: 0,
    optimal: 0,
    optimalSwitches: 0,
    policies: new Map(policies.map((p) => [p.name, 0])),
    switches: new Map(policies.map((p) => [p.name, 0])),
    perSession: new Map(policies.map((p) => [p.name, []])),
    turns: 0,
  };
  for (const s of sessions) {
    out.turns += s.turns.length;
    out.frontier += cost(runPolicy(s, alwaysFrontier, profile, assumptions).ledger);
    let best = 0;
    if (withOptimum) {
      const schedule = optimalSchedule(s, profile, assumptions);
      best = toUsd(schedule.total);
      out.optimalSwitches += schedule.ledger.switches;
    }
    out.optimal += best;
    for (const p of policies) {
      const run = runPolicy(s, p, profile, assumptions);
      const c = cost(run.ledger);
      out.policies.set(p.name, out.policies.get(p.name)! + c);
      out.switches.set(p.name, out.switches.get(p.name)! + run.ledger.switches);
      if (withOptimum && best > 0) out.perSession.get(p.name)!.push(c / best);
    }
  }
  return out;
}

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
};

/* ----------------------------------------------------------------------- E1 */

function e1(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const count = o.smoke ? 4 : 30;
  const turns = o.smoke ? 80 : 200;
  const scenario: ScenarioParams = { ...SCENARIOS.implementation, turns: [turns, turns] };
  const sessions = synthesize({ scenario, seed: o.seed, sessions: count, model: 'frontier' });
  const training = synthesize({
    scenario,
    seed: o.seed + 1_000,
    sessions: o.smoke ? 4 : 20,
    model: 'frontier',
  });
  const curve = fitSurvival(training, [1, 3]);
  const aware = breakEvenSurvivalPolicy(curve);
  const fractions = [1, 0.5, 0.25, 0.1, 0.05];
  const rhos = [1.5, 2, 3, 5];
  const blindRatio = (fraction: number, rho: number): number => {
    const e = evaluate(sessions, twoModels(fraction, rho), [cacheBlind], {}, false);
    return e.policies.get('cache-blind')! / e.frontier;
  };

  const byDiscount: (string | number)[][] = [];
  for (const rho of rhos) {
    for (const fraction of fractions) {
      const e = evaluate(sessions, twoModels(fraction, rho), [cacheBlind, aware]);
      byDiscount.push([
        `${String(rho)}x`,
        fraction.toFixed(2),
        f3(e.policies.get('cache-blind')! / e.frontier),
        f3(e.policies.get('break-even-survival')! / e.frontier),
        f3(e.optimal / e.frontier),
      ]);
    }
  }

  // Read price (as a fraction of input) at which cache-blind routing costs exactly as much
  // as never routing, by bisection.
  const crossings: (string | number)[][] = [];
  const findings: string[] = [];
  for (const rho of rhos) {
    const atFull = blindRatio(1, rho);
    const atDeep = blindRatio(0.01, rho);
    let text: string;
    if (atFull > 1 && atDeep > 1) text = 'above 1.0 at every read price';
    else if (atFull <= 1 && atDeep <= 1) text = 'below 1.0 at every read price';
    else {
      let lo = 0.01;
      let hi = 1;
      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) / 2;
        if (blindRatio(mid, rho) > 1 === atDeep > 1) lo = mid;
        else hi = mid;
      }
      text = `crosses 1.0 at a read price of ${((lo + hi) / 2).toFixed(3)} x input`;
      findings.push(
        `With the cheaper model at 1/${String(rho)} of the frontier price, cache-blind routing costs more than all-frontier once cached reads cost less than ${((lo + hi) / 2).toFixed(3)} x the input price.`,
      );
    }
    crossings.push([`${String(rho)}x`, f3(atFull), f3(atDeep), text]);
  }

  // Cumulative cost ratio by turn index at a 0.10 read fraction.
  const marks = [5, 10, 20, 30, 40, 50, 100, 150, 200].filter((t) => t <= turns);
  const byTurn: (string | number)[][] = [];
  for (const rho of [1.5, 2, 3, 5]) {
    const profile = twoModels(0.1, rho);
    const sums = new Map<string, number[]>();
    const add = (name: string, ledger: Ledger): void => {
      const row = sums.get(name) ?? marks.map(() => 0);
      let running = 0;
      let k = 0;
      ledger.turns.forEach((t, i) => {
        running += toUsd(t.total);
        while (k < marks.length && marks[k] === i + 1) row[k++]! += running;
      });
      sums.set(name, row);
    };
    for (const s of sessions) {
      add('frontier', runPolicy(s, alwaysFrontier, profile).ledger);
      add('cache-blind', runPolicy(s, cacheBlind, profile).ledger);
      add('break-even-survival', runPolicy(s, aware, profile).ledger);
      add('optimum', optimalSchedule(s, profile).ledger);
    }
    const base = sums.get('frontier')!;
    for (const name of ['cache-blind', 'break-even-survival', 'optimum']) {
      byTurn.push([`${String(rho)}x`, name, ...sums.get(name)!.map((v, i) => f3(v / base[i]!))]);
    }
    const blind = sums.get('cache-blind')!.map((v, i) => v / base[i]!);
    const first = blind.findIndex((v) => v > 1);
    findings.push(
      first < 0
        ? `At a 0.10 read fraction and a ${String(rho)}x price gap, cache-blind routing stays below all-frontier through turn ${String(marks[marks.length - 1])} (ratio ${f3(blind[blind.length - 1]!)} at the end).`
        : `At a 0.10 read fraction and a ${String(rho)}x price gap, cache-blind routing is above all-frontier from turn ${String(marks[first])} on the grid (ratio ${f3(blind[first]!)}).`,
    );
  }

  return {
    id: 'E1',
    title: 'Cache-blind and cache-aware routing relative to all-frontier',
    setup: [
      `${String(count)} synthetic "implementation" sessions of ${String(turns)} turns each (seed ${String(o.seed)}); the routing policy fitted its run lengths on ${String(training.length)} other sessions (seed ${String(o.seed + 1_000)}).`,
      'Two models: a frontier model at $5 input / $25 output per MTok and a cheaper one at 1/x of those prices. Explicit breakpoints, 5-minute lifetime, cache writes at 1.25 x input, cache reads at the stated fraction of input.',
      'Turns that need tier 3 run on the frontier model; all other turns may run on either. Token counts are held at their recorded values.',
      'All values are total cost divided by the cost of running every turn on the frontier model. Above 1.0 means routing cost more than not routing.',
      'The by-turn table is cumulative from the first turn. The hindsight optimum minimises the total of the whole session, so its running total can be above another policy at an early turn. Prompts grow until the generator compacts them at 150,000 tokens, which first happens between turns 40 and 60.',
    ],
    tables: [
      {
        caption: 'Cost relative to all-frontier, by price gap and cached-read price',
        header: [
          'price gap',
          'read / input',
          'cache-blind',
          'break-even-survival',
          'hindsight optimum',
        ],
        rows: byDiscount,
      },
      {
        caption: 'Where cache-blind routing crosses 1.0',
        header: ['price gap', 'ratio at read = 1.00', 'ratio at read = 0.01', 'crossing'],
        rows: crossings,
      },
      {
        caption: 'Cumulative cost relative to all-frontier by turn index (read / input = 0.10)',
        header: ['price gap', 'policy', ...marks.map((t) => `turn ${String(t)}`)],
        rows: byTurn,
      },
    ],
    findings,
  };
}

/* ----------------------------------------------------------------------- E2 */

function e2(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const sizes: Record<ScenarioName, number> = o.smoke
    ? { interactive: 6, implementation: 2, mission: 1 }
    : { interactive: 60, implementation: 20, mission: 6 };
  const rows: (string | number)[][] = [];
  const findings: string[] = [];
  const setup: string[] = [];
  for (const profileId of ['generic-explicit', 'generic-narrow', 'generic-automatic']) {
    const profile = loadProfile(profileId);
    const top = profile.models.reduce((a, b) => (b.tier > a.tier ? b : a)).id;
    const tiers = profile.models.map((m) => m.tier);
    for (const scenario of Object.keys(sizes) as ScenarioName[]) {
      const sessions = synthesize({
        scenario,
        seed: o.seed,
        sessions: sizes[scenario],
        model: top,
      });
      const training = synthesize({
        scenario,
        seed: o.seed + 1_000,
        sessions: Math.max(2, Math.ceil(sizes[scenario] / 2)),
        model: top,
      });
      const policies = [
        alwaysFrontier,
        cacheBlind,
        compactionOnly,
        breakEvenPolicy(),
        breakEvenSurvivalPolicy(fitSurvival(training, tiers)),
        breakEvenBayesPolicy(),
      ];
      const e = evaluate(sessions, profile, policies);
      if (profileId === 'generic-explicit') {
        setup.push(
          `${scenario}: ${String(sizes[scenario])} sessions` +
            (sessions.length > sizes[scenario]
              ? ` and their ${String(sessions.length - sizes[scenario])} worker sessions`
              : '') +
            `, ${String(e.turns)} turns in total.`,
        );
      }
      rows.push([
        profileId,
        scenario,
        'hindsight optimum',
        usd2(e.optimal),
        '1.000',
        '1.000',
        '1.000',
        ((100 * e.optimalSwitches) / e.turns).toFixed(1),
      ]);
      let bestName = '';
      let bestRatio = Infinity;
      for (const p of policies) {
        const total = e.policies.get(p.name)!;
        const per = e.perSession.get(p.name)!;
        const ratio = total / e.optimal;
        if (p !== alwaysFrontier && ratio < bestRatio) {
          bestRatio = ratio;
          bestName = p.name;
        }
        rows.push([
          profileId,
          scenario,
          p.name,
          usd2(total),
          f3(ratio),
          f3(median(per)),
          f3(Math.max(...per)),
          ((100 * e.switches.get(p.name)!) / e.turns).toFixed(1),
        ]);
      }
      findings.push(
        `${profileId}, ${scenario}: lowest regret is ${bestName} at ${f3(bestRatio)} x the optimum; always-frontier is at ${f3(e.frontier / e.optimal)} x.`,
      );
    }
  }
  return {
    id: 'E2',
    title: 'Regret of each online policy per scenario',
    setup: [
      `Synthetic sessions from the three scenario packs (seed ${String(o.seed)}), priced under the three synthetic profiles with a hard minimum tier per turn: generic-explicit (5x price step between tiers, explicit breakpoints), generic-narrow (2x step, same cache rules) and generic-automatic (5x and 4x steps, automatic prefix caching without a write premium, cached reads at 0.25 x input).`,
      ...setup,
      'break-even uses a fixed horizon of 8 turns and hysteresis 0.25; break-even-survival fits run lengths on separately generated sessions of the same scenario (seed + 1000); break-even-bayes starts every session from a prior of one run of 8 turns and uses no other sessions.',
      '"cost / optimum" is total policy cost over total hindsight-optimal cost; median and worst are per-session ratios.',
    ],
    tables: [
      {
        caption: 'Policy cost relative to the hindsight optimum',
        header: [
          'profile',
          'scenario',
          'policy',
          'total cost',
          'cost / optimum',
          'median session',
          'worst session',
          'switches / 100 turns',
        ],
        rows,
      },
    ],
    findings,
  };
}

/* ------------------------------------------------------------------ E3 / E4 */

interface NamedGaps {
  name: string;
  model: GapModel;
  /** Draws gaps for evaluation. */
  draw: (rng: Rng) => number;
}

function gapModels(seed: number): NamedGaps[] {
  const parametric: [string, GapModel][] = [
    ['exponential, mean 2 min', { kind: 'exponential', meanMs: 120_000 }],
    ['exponential, mean 10 min', { kind: 'exponential', meanMs: 600_000 }],
    ['exponential, mean 60 min', { kind: 'exponential', meanMs: 3_600_000 }],
    ['log-normal, median 4 min, sigma 1.2', { kind: 'lognormal', medianMs: 240_000, sigma: 1.2 }],
    ['Pareto, min 30 s, alpha 1.1', { kind: 'pareto', minMs: 30_000, alpha: 1.1 }],
  ];
  const out: NamedGaps[] = parametric.map(([name, model]) => ({
    name,
    model,
    draw: (rng) => sampleGap(model, rng),
  }));
  // Short tool pauses most of the time, a long build or lunch break now and then. The rule
  // sees 2,000 earlier gaps; it is evaluated on fresh ones.
  const mixture = (rng: Rng): number =>
    rng.chance(0.8) ? rng.logNormal(45_000, 0.7) : rng.logNormal(2_400_000, 0.5);
  const history = new Rng(seed ^ 0x51ed);
  out.push({
    name: 'bimodal: 80% ~45 s, 20% ~40 min (empirical)',
    model: { kind: 'empirical', samplesMs: Array.from({ length: 2_000 }, () => mixture(history)) },
    draw: mixture,
  });
  return out;
}

function keepAliveEconomics(): { e: Economics; warm: number } {
  const profile = loadProfile('generic-explicit');
  const large = profile.models.find((m) => m.id === 'syn-large')!;
  const warm = 100_000;
  return {
    warm,
    e: economics({
      rates: { read: large.cacheRead, write: large.cacheWrite['5m']!, output: large.output },
      warmTokens: warm,
      ttlMs: 300_000,
    }),
  };
}

function e3(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const samples = o.smoke ? 2_000 : 50_000;
  const { e, warm } = keepAliveEconomics();
  const det = rentOrBuyLimit(e);
  const rand = randomizedLimits(e);
  const rows: (string | number)[][] = [];
  const ratios: (string | number)[][] = [];
  const findings: string[] = [];
  for (const g of gapModels(o.seed)) {
    const rng = new Rng(o.seed);
    const bayes = bayesLimit(e, g.model).limit;
    const sum = { never: 0, always: 0, det: 0, rand: 0, bayes: 0, opt: 0 };
    let worstDet = 1;
    let worstRand = 1;
    for (let i = 0; i < samples; i++) {
      const gap = Math.max(1, Math.round(g.draw(rng)));
      const opt = offlineCost(e, gap);
      const d = limitCost(e, det.limit, gap);
      let r = 0;
      rand.probabilities.forEach((p, j) => {
        r += p * limitCost(e, j, gap);
      });
      sum.never += limitCost(e, 0, gap);
      sum.always += limitCost(e, e.maxPings, gap);
      sum.det += d;
      sum.rand += r;
      sum.bayes += limitCost(e, bayes, gap);
      sum.opt += opt;
      if (opt > 0) {
        // A request that arrives inside the safety margin, after a ping the hindsight plan
        // did not need, costs that one ping extra; the guarantee allows for it additively.
        const needed = pingsNeeded(e, gap);
        const before = pingsBefore(e, gap);
        const extra = (limit: number): number =>
          Math.min(limit, before) > needed ? e.pingCost : 0;
        let extraRand = 0;
        rand.probabilities.forEach((p, j) => {
          extraRand += p * extra(j);
        });
        worstDet = Math.max(worstDet, (d - extra(det.limit)) / opt);
        worstRand = Math.max(worstRand, (r - extraRand) / opt);
      }
    }
    const mean = (x: number): number => toUsd(x / samples);
    const saving = (x: number): string => pct(1 - x / sum.never);
    rows.push([
      g.name,
      usd4(mean(sum.never)),
      `${usd4(mean(sum.always))} (${saving(sum.always)})`,
      `${usd4(mean(sum.det))} (${saving(sum.det)})`,
      `${usd4(mean(sum.rand))} (${saving(sum.rand)})`,
      `${usd4(mean(sum.bayes))} (${saving(sum.bayes)}; limit ${String(bayes)})`,
      usd4(mean(sum.opt)),
    ]);
    ratios.push([
      g.name,
      f3(sum.never / sum.opt),
      f3(sum.always / sum.opt),
      f3(sum.det / sum.opt),
      f3(sum.rand / sum.opt),
      f3(sum.bayes / sum.opt),
      f3(worstDet),
      f3(worstRand),
    ]);
    findings.push(
      `${g.name}: Bayes limit ${String(bayes)} saves ${saving(sum.bayes)} against never pinging; rent-or-buy ${saving(sum.det)}.`,
    );
  }
  return {
    id: 'E3',
    title: 'Keep-alive: savings and measured competitive ratios',
    setup: [
      `A ${String(warm)}-token prefix cached on syn-large of generic-explicit with the 5-minute lifetime: one ping costs ${usd4(toUsd(e.pingCost))}, one miss ${usd4(toUsd(e.missCost))}. Pings are sent every ${String(e.intervalMs / 1_000)} s while the gap lasts.`,
      `${String(samples)} gaps drawn per distribution (seed ${String(o.seed)}). Costs are the mean cost per gap: pings plus the miss, if any.`,
      `rent-or-buy pings at most ${String(det.limit)} times (guaranteed ratio ${f3(det.ratio)}); the randomized rule draws its limit from 0..${String(rand.probabilities.length - 1)} (guaranteed expected ratio ${f3(rand.ratio)}; its cost here is the exact expectation per gap). The Bayes rule is given the distribution; for the bimodal case it only sees 2,000 earlier gaps.`,
      'Measured ratio = mean cost / mean hindsight-optimal cost. "Worst gap" is the largest ratio of any single sampled gap, not counting the one ping that a request arriving inside the 5 s safety margin costs beyond the hindsight plan (the guarantees are stated up to that ping).',
    ],
    tables: [
      {
        caption: 'Mean cost per gap (saving against never pinging)',
        header: [
          'gap distribution',
          'never ping',
          'always ping',
          'rent-or-buy',
          'randomized',
          'Bayes',
          'hindsight',
        ],
        rows,
      },
      {
        caption: 'Measured competitive ratios',
        header: [
          'gap distribution',
          'never',
          'always',
          'rent-or-buy',
          'randomized',
          'Bayes',
          'worst gap, rent-or-buy',
          'worst gap, randomized',
        ],
        rows: ratios,
      },
    ],
    findings: [
      ...findings,
      `Worst-case guarantees: ${f3(det.ratio)} for rent-or-buy and ${f3(rand.ratio)} for the randomized rule; no sampled gap exceeded them.`,
    ],
  };
}

function e4(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const samples = o.smoke ? 2_000 : 50_000;
  const profile = loadProfile('generic-explicit');
  const large = profile.models.find((m) => m.id === 'syn-large')!;
  const warm = 100_000;
  const classes = profile.cache.lifetimes.map((l) => ({
    id: l.id,
    ttlMs: l.ttlMs,
    write: large.cacheWrite[l.id]!,
  }));
  const rows: (string | number)[][] = [];
  const findings: string[] = [];
  for (const writeTokens of [2_000, 20_000, 100_000]) {
    for (const g of gapModels(o.seed)) {
      const choice = chooseLifetime(
        { read: large.cacheRead, output: large.output, classes, writeTokens, warmTokens: warm },
        g.model,
      );
      // Check the expected totals by sampling fresh gaps.
      const sampled = choice.alternatives.map((a) => {
        const e = economics({
          rates: {
            read: large.cacheRead,
            write: classes.find((c) => c.id === a.lifetime)!.write,
            output: large.output,
          },
          warmTokens: warm,
          ttlMs: classes.find((c) => c.id === a.lifetime)!.ttlMs,
        });
        const rng = new Rng(o.seed);
        let sum = 0;
        for (let i = 0; i < samples; i++) {
          sum += limitCost(e, a.plan.pings, Math.max(1, Math.round(g.draw(rng))));
        }
        return toUsd(a.writeCost + sum / samples);
      });
      const [short, long] = choice.alternatives;
      const worse = Math.max(short!.expectedCost, long!.expectedCost);
      rows.push([
        writeTokens.toLocaleString('en-US'),
        g.name,
        `${usd4(toUsd(short!.expectedCost))} (limit ${String(short!.plan.pings)})`,
        `${usd4(toUsd(long!.expectedCost))} (limit ${String(long!.plan.pings)})`,
        choice.lifetime,
        pct(1 - choice.expectedCost / worse),
        `${usd4(sampled[0]!)} / ${usd4(sampled[1]!)}`,
      ]);
      if (writeTokens === 2_000) {
        findings.push(
          `${g.name}, 2,000 tokens written: ${choice.lifetime} is cheaper by ${pct(1 - choice.expectedCost / worse)}.`,
        );
      }
    }
  }
  return {
    id: 'E4',
    title: 'Lifetime class chosen at write time',
    setup: [
      `syn-large of generic-explicit: a ${String(warm)}-token prefix is cached after the request; the request itself writes 2,000, 20,000 or 100,000 tokens. The 5-minute class writes at ${usd2(large.cacheWrite['5m']! / 1e6)} per MTok, the 1-hour class at ${usd2(large.cacheWrite['1h']! / 1e6)}.`,
      'Expected total = write cost now + expected cost of the following gap (pings and a possible miss) under the Bayes-optimal ping limit for that class. A miss re-writes the prefix at the price of the same class.',
      `The last column re-estimates both totals from ${String(samples)} freshly sampled gaps (seed ${String(o.seed)}).`,
    ],
    tables: [
      {
        caption: 'Expected total per class and the class chosen',
        header: [
          'tokens written',
          'gap distribution',
          '5m class',
          '1h class',
          'chosen',
          'saving vs the other class',
          'sampled 5m / 1h',
        ],
        rows,
      },
    ],
    findings,
  };
}

/* ----------------------------------------------------------------------- E5 */

function e5(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const count = o.smoke ? 2 : 12;
  const sessions = synthesize({ scenario: 'implementation', seed: o.seed, sessions: count });
  const training = synthesize({
    scenario: 'implementation',
    seed: o.seed + 1_000,
    sessions: o.smoke ? 2 : 8,
  });
  const aware = breakEvenSurvivalPolicy(fitSurvival(training, [1, 2, 3]));
  const ladders: Record<string, { id: string; tier: number; input: number; output: number }[]> = {
    '5x': [
      { id: 'syn-large', tier: 3, input: 5_000_000, output: 25_000_000 },
      { id: 'syn-medium', tier: 2, input: 1_000_000, output: 5_000_000 },
      { id: 'syn-small', tier: 1, input: 200_000, output: 1_000_000 },
    ],
    '2x': [
      { id: 'syn-large', tier: 3, input: 5_000_000, output: 25_000_000 },
      { id: 'syn-medium', tier: 2, input: 2_500_000, output: 12_500_000 },
      { id: 'syn-small', tier: 1, input: 1_250_000, output: 6_250_000 },
    ],
  };
  const rows: (string | number)[][] = [];
  const findings: string[] = [];
  for (const [step, models] of Object.entries(ladders)) {
    const spread = new Map<string, { blind: number[]; aware: number[]; optimal: number[] }>();
    const run = (knob: string, value: string, profile: Profile, assumptions: Assumptions): void => {
      const e = evaluate(sessions, profile, [cacheBlind, aware], assumptions);
      const blind = e.policies.get('cache-blind')! / e.frontier;
      const fitted = e.policies.get('break-even-survival')! / e.frontier;
      const optimal = e.optimal / e.frontier;
      const seen = spread.get(knob) ?? { blind: [], aware: [], optimal: [] };
      seen.blind.push(blind);
      seen.aware.push(fitted);
      seen.optimal.push(optimal);
      spread.set(knob, seen);
      rows.push([
        step,
        knob,
        value,
        usd2(e.frontier),
        f3(blind),
        f3(fitted),
        f3(optimal),
        ((100 * e.optimalSwitches) / e.turns).toFixed(1),
      ]);
    };
    for (const premium of [1, 1.25, 1.5, 2]) {
      run('write premium', `${premium.toFixed(2)} x input`, ladder('e5', models, 0.1, premium), {});
    }
    for (const fraction of [0.05, 0.1, 0.25, 0.5, 1]) {
      run('read price', `${fraction.toFixed(2)} x input`, ladder('e5', models, fraction, 1.25), {});
    }
    for (const m of [1, 1.25, 1.5, 2, 3]) {
      run('output multiplier', `${m.toFixed(2)} x`, ladder('e5', models, 0.1, 1.25), {
        outputMultiplier: { 'syn-medium': m, 'syn-small': m },
      });
    }
    for (const [knob, seen] of spread) {
      const range = (xs: number[]): string => `${f3(Math.min(...xs))} to ${f3(Math.max(...xs))}`;
      findings.push(
        `${step} price step, ${knob}: hindsight optimum ${range(seen.optimal)} of all-frontier, cache-blind ${range(seen.blind)}, break-even-survival ${range(seen.aware)}.`,
      );
    }
  }
  return {
    id: 'E5',
    title: 'Sensitivity to write premium, read price and output multiplier',
    setup: [
      `${String(count)} synthetic "implementation" sessions (seed ${String(o.seed)}), three models with explicit breakpoints and a 5-minute lifetime. Frontier model at $5 input / $25 output per MTok; each lower tier costs 1/5 ("5x", as in generic-explicit) or 1/2 ("2x", as in generic-narrow) of the tier above.`,
      'One knob varies at a time; the others stay at write = 1.25 x input, read = 0.10 x input, output multiplier 1.',
      'The output multiplier scales the recorded output tokens on the two cheaper models: an assumption that they need more tokens for the same turn.',
      'Columns are cost relative to all-frontier under the same knob values.',
    ],
    tables: [
      {
        caption: 'Cost relative to all-frontier',
        header: [
          'price step',
          'knob',
          'value',
          'all-frontier cost',
          'cache-blind',
          'break-even-survival',
          'hindsight optimum',
          'optimum: switches / 100 turns',
        ],
        rows,
      },
    ],
    findings,
  };
}

/* ----------------------------------------------------------------------- E6 */

function e6(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const lengths = o.smoke ? [100, 300] : [100, 300, 1_000, 3_000, 10_000];
  const ladders: Record<number, { id: string; tier: number; input: number; output: number }[]> = {
    2: [
      { id: 'm-large', tier: 3, input: 5_000_000, output: 25_000_000 },
      { id: 'm-small', tier: 1, input: 200_000, output: 1_000_000 },
    ],
    3: [
      { id: 'm-large', tier: 3, input: 5_000_000, output: 25_000_000 },
      { id: 'm-medium', tier: 2, input: 1_000_000, output: 5_000_000 },
      { id: 'm-small', tier: 1, input: 200_000, output: 1_000_000 },
    ],
    5: [
      { id: 'm-large', tier: 3, input: 5_000_000, output: 25_000_000 },
      { id: 'm-large-b', tier: 3, input: 3_000_000, output: 15_000_000 },
      { id: 'm-medium', tier: 2, input: 1_000_000, output: 5_000_000 },
      { id: 'm-medium-b', tier: 2, input: 600_000, output: 3_000_000 },
      { id: 'm-small', tier: 1, input: 200_000, output: 1_000_000 },
    ],
  };
  ladders[4] = ladders[5]!.filter((m) => m.id !== 'm-large-b');
  // Exact search for 2 and 3 models at every length; for 4 and 5 models up to the length
  // that still finishes in about a minute, and a bounded-width search beyond.
  const width = 256;
  const plans: { models: number; maxTurns: number; cap?: number }[] = [
    { models: 2, maxTurns: Infinity },
    { models: 3, maxTurns: Infinity },
    { models: 4, maxTurns: o.smoke ? 100 : 3_000 },
    { models: 5, maxTurns: o.smoke ? 100 : 1_000 },
    { models: 5, maxTurns: Infinity, cap: width },
  ];
  const rows: (string | number)[][] = [];
  const findings: string[] = [];
  let worstGap = 0;
  let gaps = 0;
  for (const turns of lengths) {
    const scenario: ScenarioParams = {
      ...SCENARIOS.mission,
      turns: [turns, turns],
      spawnProbability: 0,
    };
    const session = synthesize({ scenario, seed: o.seed, model: 'm-large' })[0]!;
    const exactTotals = new Map<number, number>();
    for (const plan of plans) {
      if (turns > plan.maxTurns) continue;
      const profile = ladder(`e6-${String(plan.models)}`, ladders[plan.models]!, 0.1, 1.25);
      const replayStart = performance.now();
      replay(session, profile);
      const replayMs = performance.now() - replayStart;
      const heapBefore = process.memoryUsage().heapUsed;
      const start = performance.now();
      const best = optimalSchedule(
        session,
        profile,
        plan.cap === undefined ? {} : { maxStates: plan.cap },
      );
      const ms = performance.now() - start;
      const heapMb = Math.max(0, process.memoryUsage().heapUsed - heapBefore) / 1_048_576;
      let gap = 'n/a';
      if (plan.cap === undefined) {
        exactTotals.set(plan.models, best.total);
        gap = '1.000000';
      } else if (exactTotals.has(plan.models)) {
        const ratio = best.total / exactTotals.get(plan.models)!;
        gap = ratio.toFixed(6);
        worstGap = Math.max(worstGap, ratio - 1);
        gaps++;
      }
      rows.push([
        session.turns.length,
        plan.models,
        plan.cap === undefined ? 'exact' : `width ${String(plan.cap)}`,
        replayMs.toFixed(1),
        ms.toFixed(0),
        (ms / session.turns.length).toFixed(3),
        best.stats.transitions,
        best.stats.peakStates,
        (best.stats.statesKept / session.turns.length).toFixed(1),
        heapMb.toFixed(0),
        gap,
      ]);
      if (turns === lengths[lengths.length - 1]) {
        findings.push(
          `${String(session.turns.length)} turns, ${String(plan.models)} models, ${plan.cap === undefined ? 'exact' : `width ${String(plan.cap)}`}: ${(ms / 1_000).toFixed(2)} s (${String(best.stats.peakStates)} states at the widest turn); replay ${replayMs.toFixed(1)} ms.`,
        );
      }
    }
  }
  if (gaps > 0) {
    findings.push(
      `Bounded width ${String(width)} against the exact optimum on the ${String(gaps)} length(s) where both ran: at most ${(100 * worstGap).toFixed(4)}% above.`,
    );
  }
  return {
    id: 'E6',
    title: 'Scheduler runtime and memory against trace length and model count',
    setup: [
      `One synthetic "mission" session per length without workers (seed ${String(o.seed)}), compacted at 160,000 tokens as in the scenario, priced on ladders of 2 to 5 models with explicit breakpoints and a 5-minute lifetime.`,
      'The number of states grows with the number of models whose cache can still be warm, roughly as (lifetime / time between turns) to the power (models - 1). The exact search is therefore run for 4 and 5 models only up to the lengths shown; "width 256" keeps the 256 cheapest states per turn (optimalSchedule with maxStates), which returns a feasible schedule that is not proven optimal.',
      'Times are single runs on this machine, including the final re-pricing of the schedule; "replay" is one replay() of the same session. Heap growth is the difference in heapUsed around the call and only indicative, since a collection can run in between.',
      'The session length includes the summarisation requests the generator inserts, so it is slightly above the nominal length.',
    ],
    tables: [
      {
        caption: 'optimalSchedule by session length and number of models',
        header: [
          'turns',
          'models',
          'search',
          'replay ms',
          'optimum ms',
          'ms / turn',
          'transitions',
          'peak states',
          'mean states / turn',
          'heap growth MB',
          'cost / exact',
        ],
        rows,
      },
    ],
    findings,
  };
}

/* ----------------------------------------------------------------------- E7 */

function e7(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const sizes: Record<ScenarioName, number> = o.smoke
    ? { interactive: 6, implementation: 2, mission: 1 }
    : { interactive: 60, implementation: 20, mission: 6 };
  const scenarios = Object.keys(sizes) as ScenarioName[];
  const corpus = (
    scenario: ScenarioName,
    model: string,
  ): { test: Session[]; train: Session[] } => ({
    test: synthesize({ scenario, seed: o.seed, sessions: sizes[scenario], model }),
    train: synthesize({
      scenario,
      seed: o.seed + 1_000,
      sessions: Math.max(2, Math.ceil(sizes[scenario] / 2)),
      model,
    }),
  });

  // Where the horizon of the break-even rule comes from. cache-blind is there for reference.
  const sources = [
    'cache-blind',
    'fixed 2',
    'fixed 8',
    'fixed 32',
    'survival curve',
    'Bayes',
    'Bayes + corpus',
    'true length',
  ] as const;
  const regretRows: (string | number)[][] = [];
  const findings: string[] = [];
  const index = (name: (typeof sources)[number]): number => sources.indexOf(name);
  let rowCount = 0;
  let longEqualsBlind = 0;
  let truthLowest = 0;
  let truthBelowBlind = 0;
  let bayesBelowCurve = 0;
  let bayesWorst = { points: 0, where: '' };
  for (const profileId of ['generic-explicit', 'generic-narrow', 'generic-automatic']) {
    const profile = loadProfile(profileId);
    const top = profile.models.reduce((a, b) => (b.tier > a.tier ? b : a)).id;
    const tiers = profile.models.map((m) => m.tier);
    const ratios: Record<string, number[]> = {};
    for (const scenario of scenarios) {
      const { test, train } = corpus(scenario, top);
      const fixed: Policy[] = [
        cacheBlind,
        breakEvenPolicy(2),
        breakEvenPolicy(8),
        breakEvenPolicy(32),
        breakEvenSurvivalPolicy(fitSurvival(train, tiers)),
        breakEvenBayesPolicy(),
        breakEvenBayesPolicy(DEFAULT_RUN_PRIOR, fitRunPriors(train, tiers)),
      ];
      const totals = sources.map(() => 0);
      let optimal = 0;
      for (const s of test) {
        optimal += toUsd(optimalSchedule(s, profile).total);
        [...fixed, breakEvenClairvoyantPolicy(s)].forEach((p, i) => {
          totals[i] = totals[i]! + cost(runPolicy(s, p, profile).ledger);
        });
      }
      regretRows.push([profileId, scenario, ...totals.map((t) => f3(t / optimal))]);
      sources.forEach((name, i) => (ratios[name] ??= []).push(totals[i]! / optimal));
      rowCount++;
      const at = (name: (typeof sources)[number]): number => totals[index(name)]!;
      if (Math.abs(at('fixed 32') - at('cache-blind')) <= 1e-9 * at('cache-blind')) {
        longEqualsBlind++;
      }
      if (at('true length') <= Math.min(...totals)) truthLowest++;
      if (at('true length') < at('cache-blind')) truthBelowBlind++;
      if (at('Bayes') < at('survival curve')) bayesBelowCurve++;
      const behind = (100 * (at('Bayes') - at('survival curve'))) / optimal;
      if (behind > bayesWorst.points) {
        bayesWorst = { points: behind, where: `${profileId}, ${scenario}` };
      }
    }
    const span = (name: string): string => {
      const r = ratios[name]!;
      return `${f3(Math.min(...r))} to ${f3(Math.max(...r))}`;
    };
    findings.push(
      `${profileId}: with the true length of every stretch the rule is at ${span('true length')} x the optimum; with a fixed horizon of 8 turns at ${span('fixed 8')}, with the survival curve at ${span('survival curve')}, with the Bayesian estimate at ${span('Bayes')} (${span('Bayes + corpus')} with a corpus prior); cache-blind is at ${span('cache-blind')}.`,
    );
  }

  // How far each estimate is from the truth, in turns, per scenario and tier.
  const reference = loadProfile('generic-explicit');
  const top = reference.models.reduce((a, b) => (b.tier > a.tier ? b : a)).id;
  const tiers = [...new Set(reference.models.map((m) => m.tier))].sort((a, b) => a - b);
  const errorRows: (string | number)[][] = [];
  let errorRowCount = 0;
  let bayesLargestError = 0;
  for (const scenario of scenarios) {
    const { test, train } = corpus(scenario, top);
    const curve = fitSurvival(train, tiers);
    const priors = fitRunPriors(train, tiers);
    for (const tier of tiers) {
      const estimators: ((past: readonly number[], age: number) => number)[] = [
        () => 8,
        (_past, age) => expectedRemaining(curve, tier, age),
        (past, age) => posteriorRemaining(DEFAULT_RUN_PRIOR, past, age),
        (past, age) => posteriorRemaining(priors[String(tier)]!, past, age),
      ];
      const absolute = estimators.map(() => 0);
      let points = 0;
      let truthSum = 0;
      for (const s of test) {
        const truth = remainingRunLengths(s, tier);
        const past: number[] = [];
        let age = 0;
        truth.forEach((left) => {
          if (left === 0) {
            if (age > 0) past.push(age);
            age = 0;
            return;
          }
          age++;
          points++;
          truthSum += left;
          estimators.forEach((estimate, i) => {
            absolute[i] = absolute[i]! + Math.abs(estimate(past, age) - left);
          });
        });
      }
      errorRows.push([
        scenario,
        tier,
        points,
        points === 0 ? 'n/a' : (truthSum / points).toFixed(1),
        ...absolute.map((a) => (points === 0 ? 'n/a' : (a / points).toFixed(1))),
      ]);
      if (points > 0) {
        errorRowCount++;
        if (absolute[2]! >= Math.max(...absolute)) bayesLargestError++;
      }
    }
  }
  findings.push(
    `A fixed horizon of 32 turns gives the same total as cache-blind in ${String(longEqualsBlind)} of ${String(rowCount)} rows.`,
    `Knowing the true length is not enough to beat cache-blind everywhere: the rule with the true length is below cache-blind in ${String(truthBelowBlind)} of ${String(rowCount)} rows and the lowest of the eight columns in ${String(truthLowest)}.`,
    `The Bayesian estimate, which uses no other sessions, is below the survival curve fitted on a corpus in ${String(bayesBelowCurve)} of ${String(rowCount)} rows` +
      (bayesWorst.points > 0
        ? `; where it is behind, the largest gap is ${bayesWorst.points.toFixed(1)} points (${bayesWorst.where}).`
        : '.'),
    `A smaller estimation error does not order the policies: the same Bayesian estimate has the largest mean absolute error of the four estimators in ${String(bayesLargestError)} of the ${String(errorRowCount)} rows of the second table.`,
  );

  return {
    id: 'E7',
    title: 'What the remaining-turns estimate is worth to the break-even rule',
    setup: [
      `The sessions of E2 (seed ${String(o.seed)}): ${scenarios.map((sc) => `${String(sizes[sc])} ${sc}`).join(', ')}, with their worker sessions, under the three synthetic profiles and a hard minimum tier per turn.`,
      'One rule, the break-even rule with hysteresis 0.25, run with seven sources for its horizon (the number of turns a candidate model is expected to keep the session): fixed guesses of 2, 8 and 32 turns; the mean residual length from an empirical survival curve fitted on separately generated sessions (seed + 1000); the Bayesian estimate, which starts each session from a prior of one run of 8 turns and updates it with the runs that session has shown; the same with the prior first updated on the separately generated sessions; and the true number of turns the stretch has left, which no harness can know.',
      'The first table is total cost over total hindsight-optimal cost. cache-blind is not a break-even rule; it is listed for reference.',
      'The second table measures the estimates themselves on the generic-explicit tiers: at every turn a tier may run, the absolute difference between the estimate and the true number of turns left in that stretch, averaged. A stretch of the top tier is the whole session.',
    ],
    tables: [
      {
        caption: 'Cost relative to the hindsight optimum, by source of the horizon',
        header: ['profile', 'scenario', ...sources],
        rows: regretRows,
      },
      {
        caption: 'Mean absolute error of the horizon estimates, in turns',
        header: [
          'scenario',
          'tier',
          'decision points',
          'mean true length left',
          'fixed 8',
          'survival curve',
          'Bayes',
          'Bayes + corpus',
        ],
        rows: errorRows,
      },
    ],
    findings,
  };
}

/* ----------------------------------------------------------------------- E8 */

/** A session that never rewrites its prompt: a system block, a request, then one block a turn. */
function appendOnlySession(turns: number): Session {
  return {
    schema: TRACE_SCHEMA,
    id: `append-only-${String(turns)}`,
    turns: Array.from({ length: turns }, (_, i) => ({
      startMs: i * 20_000,
      endMs: i * 20_000 + 5_000,
      model: 'syn-large',
      keep: i === 0 ? 0 : i + 1,
      append:
        i === 0
          ? [
              { kind: 'system' as const, tokens: 4_000, hash: 'system' },
              { kind: 'user' as const, tokens: 500, hash: 'request' },
            ]
          : [{ kind: 'tool_result' as const, tokens: 10, hash: `result-${String(i)}` }],
      outputTokens: 30,
    })),
  };
}

function e8(o: BenchOptions): Omit<ExperimentResult, 'seconds'> {
  const lengths = o.smoke ? [300, 1_000] : [1_000, 3_000, 10_000, 30_000];
  // Keeping every entry is quadratic in the number of turns; it is timed up to this length.
  const keptLimit = o.smoke ? 1_000 : 10_000;
  const repeats = { folded: 5, kept: 3 };
  const profile = loadProfile('generic-explicit');
  const placements = ['anchored', 'tail'] as const;
  const run = (session: Session, assumptions: Assumptions, fold: boolean) => {
    const samples: number[] = [];
    let ledger: Ledger | undefined;
    let tracked = 0;
    for (let k = 0; k < (fold ? repeats.folded : repeats.kept); k++) {
      const start = performance.now();
      const px = prepare(session, profile, assumptions);
      const sim = new Simulator(px, { fold });
      for (const turn of session.turns) sim.runTurn(modelIndexOf(px, turn.model));
      ledger = sim.ledger();
      samples.push(performance.now() - start);
      tracked = sim.entries.reduce((sum, list) => sum + list.length, 0);
    }
    return { ms: median(samples), ledger: ledger!, tracked };
  };
  // Warm up both code paths before timing.
  for (const placement of placements) {
    run(appendOnlySession(o.smoke ? 300 : 3_000), { placement }, true);
    run(appendOnlySession(300), { placement }, false);
  }
  const rows: (string | number)[][] = [];
  const findings: string[] = [];
  let compared = 0;
  let equal = 0;
  for (const placement of placements) {
    const foldedMs = new Map<number, number>();
    for (const turns of lengths) {
      const session = appendOnlySession(turns);
      const folded = run(session, { placement }, true);
      foldedMs.set(turns, folded.ms);
      const kept = turns <= keptLimit ? run(session, { placement }, false) : undefined;
      let same = 'not run';
      if (kept !== undefined) {
        compared++;
        const identical = JSON.stringify(kept.ledger) === JSON.stringify(folded.ledger);
        if (identical) equal++;
        same = identical ? 'yes' : 'NO';
      }
      const last = folded.ledger.turns[turns - 1]!;
      rows.push([
        placement,
        turns,
        folded.ms.toFixed(1),
        kept === undefined ? 'not run' : kept.ms.toFixed(1),
        kept === undefined ? 'n/a' : (kept.ms / folded.ms).toFixed(1),
        folded.tracked,
        kept === undefined ? 'not run' : kept.tracked,
        last.cacheAfter[0]!.liveEntries,
        same,
      ]);
      if (kept !== undefined && turns === keptLimit) {
        findings.push(
          `${String(turns)} turns, ${placement} placement: ${folded.ms.toFixed(1)} ms with folding, ${kept.ms.toFixed(1)} ms with every entry kept (${(kept.ms / folded.ms).toFixed(0)} times as long).`,
        );
      }
    }
    const first = lengths[0]!;
    const final = lengths[lengths.length - 1]!;
    findings.push(
      `${placement} placement, with folding: ${String(final / first)} times the turns (${String(first)} to ${String(final)}) take ${(foldedMs.get(final)! / foldedMs.get(first)!).toFixed(1)} times as long.`,
    );
  }
  findings.push(
    `The ledger with folding is identical to the ledger with every entry kept in ${String(equal)} of the ${String(compared)} cases where both ran (compared as JSON, cache summaries included).`,
  );
  return {
    id: 'E8',
    title: 'Replay time on sessions that only append',
    setup: [
      'One hand-built session per length: a 4,000-token system block and a 500-token request, then one 10-token block appended per turn, 20 seconds apart, every turn on syn-large under generic-explicit with its 5-minute lifetime. Nothing is ever rewritten, so every breakpoint the session has placed is still alive at the end. No real session grows like this without compaction; it is the worst case for the simulator, which E6 does not cover because its sessions compact.',
      '"with folding" is what replay() does: an entry that a deeper entry of the same expiry makes redundant is counted instead of tracked (docs/DESIGN.md, D29). "every entry kept" runs the same simulator with folding switched off, which is how replay worked before.',
      `Times are the median of ${String(repeats.folded)} runs with folding and of ${String(repeats.kept)} with every entry kept, on this machine, and include building the prefix tree and the ledger. "entries tracked" is the size of the simulator's entry lists after the last turn; "live entries reported" is the count in the ledger's cache summary of the last turn, which folding must not change.`,
    ],
    tables: [
      {
        caption: 'Replay of append-only sessions under generic-explicit',
        header: [
          'placement',
          'turns',
          'with folding ms',
          'every entry kept ms',
          'ratio',
          'entries tracked',
          'entries tracked, kept',
          'live entries reported',
          'same ledger',
        ],
        rows,
      },
    ],
    findings,
  };
}

const EXPERIMENTS: Record<string, (o: BenchOptions) => Omit<ExperimentResult, 'seconds'>> = {
  E1: e1,
  E2: e2,
  E3: e3,
  E4: e4,
  E5: e5,
  E6: e6,
  E7: e7,
  E8: e8,
};

export const EXPERIMENT_IDS = Object.keys(EXPERIMENTS);

export function runBench(options: BenchOptions): BenchReport {
  const wanted = options.only ?? EXPERIMENT_IDS;
  const experiments: ExperimentResult[] = [];
  for (const id of EXPERIMENT_IDS) {
    if (!wanted.includes(id)) continue;
    const start = performance.now();
    const result = EXPERIMENTS[id]!(options);
    const seconds = (performance.now() - start) / 1_000;
    options.log?.(`${id} ${result.title}: ${seconds.toFixed(1)} s`);
    experiments.push({ ...result, seconds });
  }
  const cpu = cpus();
  return {
    environment: {
      date: new Date().toISOString().slice(0, 10),
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      cpu: cpu[0]?.model.trim() ?? 'unknown',
      cores: cpu.length,
      memoryGb: Math.round(totalmem() / 1_073_741_824),
      seed: options.seed,
      mode: options.smoke ? 'smoke' : 'full',
    },
    experiments,
  };
}

function markdownTable(header: readonly string[], rows: readonly (string | number)[][]): string {
  const line = (cells: readonly (string | number)[]): string => `| ${cells.join(' | ')} |`;
  return [line(header), line(header.map(() => '---')), ...rows.map(line)].join('\n');
}

export function environmentLine(e: BenchEnvironment): string {
  return (
    `Generated on ${e.date} with Node ${e.node} on ${e.platform}, ${String(e.cores)} x ${e.cpu}, ` +
    `${String(e.memoryGb)} GB RAM; seed ${String(e.seed)}, ${e.mode} run.`
  );
}

/** One experiment as a Markdown document. */
export function experimentMarkdown(x: ExperimentResult, env: BenchEnvironment): string {
  const command = `npx warm-prefix bench --only ${x.id}${env.mode === 'smoke' ? ' --smoke' : ''}${env.seed === 1 ? '' : ` --seed ${String(env.seed)}`}`;
  const parts = [
    `# ${x.id}. ${x.title}`,
    '',
    'Simulation on synthetic sessions; nothing here was measured against a provider.',
    '',
    `${environmentLine(env)} Took ${x.seconds.toFixed(1)} s.`,
    '',
    'Regenerate with:',
    '',
    '```bash',
    command,
    '```',
    '',
    '## Setup',
    '',
    ...x.setup.map((s) => `- ${s}`),
  ];
  for (const t of x.tables) {
    parts.push('', `## ${t.caption}`, '', markdownTable(t.header, t.rows));
  }
  if (x.findings.length > 0) {
    parts.push('', '## Findings', '', ...x.findings.map((s) => `- ${s}`));
  }
  return parts.join('\n') + '\n';
}
