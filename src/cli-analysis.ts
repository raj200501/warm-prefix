/**
 * CLI commands that answer "what would it have cost" and "what should I do": optimal, regret,
 * breakeven, keepalive.
 */
import { readFileSync } from 'node:fs';
import { UsageError, type Args, type Io } from './args.js';
import {
  compactionBreakEven,
  forkCost,
  forkSpecBreakEven,
  pays,
  ratesOf,
  runCost,
  specCost,
  switchBreakEven,
  type Rates,
} from './breakeven.js';
import {
  checkFlags,
  COMMON,
  COMMON_FLAGS,
  flag,
  load,
  countFlag,
  inFile,
  numberFlag,
  type Command,
} from './commands.js';
import { DEFAULT_RUN_PRIOR, fitSurvival } from './estimator.js';
import {
  ledgerSummary,
  ledgerTable,
  notes,
  percent,
  table,
  usd,
  wrap,
  type Cell,
} from './format.js';
import {
  chooseLifetime,
  economics,
  expectedLimitCost,
  keepAlivePlan,
  randomizedLimits,
  rentOrBuyLimit,
  type GapModel,
  type KeepAlivePlan,
  type KeepAliveState,
} from './keepalive.js';
import { replay } from './ledger.js';
import { optimalSchedule, type Constraints } from './optimal.js';
import { makePolicy, POLICY_KINDS, regret, type PolicySpec } from './policy.js';
import { findModel, lifetimeTtl, loadProfile } from './profile.js';
import { parseTrace } from './trace.js';
import type { Profile } from './types.js';

function constraintsOf(args: Args, base: Constraints): Constraints {
  const models = flag(args, 'models');
  return models === undefined ? base : { ...base, models: models.split(',').filter((m) => m) };
}

/** "0-3 syn-large, 4-17 syn-small, ..." */
export function runs(assignment: readonly string[]): string {
  const parts: string[] = [];
  let start = 0;
  for (let i = 1; i <= assignment.length; i++) {
    if (i === assignment.length || assignment[i] !== assignment[start]) {
      parts.push(
        `${start === i - 1 ? String(start) : `${String(start)}-${String(i - 1)}`} ${assignment[start]!}`,
      );
      start = i;
    }
  }
  return parts.join(', ');
}

function optimalCommand(args: Args, io: Io): number {
  checkFlags(args, [...COMMON_FLAGS, 'models', 'all']);
  const { session, profile, assumptions } = load(args);
  const constraints = constraintsOf(args, assumptions);
  const recorded = replay(session, profile, assumptions);
  const started = performance.now();
  const best = optimalSchedule(session, profile, constraints);
  const elapsedMs = performance.now() - started;
  if (args.flags.has('json')) {
    io.out(
      JSON.stringify(
        {
          session: session.id,
          profile: profile.id,
          recordedTotal: recorded.totals.total,
          optimalTotal: best.total,
          assignment: best.assignment,
          stats: best.stats,
          ledger: best.ledger,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const saved = recorded.totals.total - best.total;
  io.out(
    `session ${session.id}: ${String(session.turns.length)} turns, profile ${profile.id} (as of ${profile.asOf})`,
  );
  io.out(
    `as recorded        ${usd(recorded.totals.total, 6)}  (${String(recorded.switches)} switches)`,
  );
  io.out(
    `hindsight optimum  ${usd(best.total, 6)}  (${String(best.ledger.switches)} switches)` +
      (recorded.totals.total > 0
        ? `  ${percent(saved / recorded.totals.total)} below the recorded cost`
        : ''),
  );
  io.out('');
  io.out(`schedule: ${runs(best.assignment)}`);
  io.out('');
  io.out(
    `search: ${String(best.stats.transitions)} transitions, at most ${String(best.stats.peakStates)} states per turn, ` +
      `${String(best.stats.dominated)} dominated states dropped, ${elapsedMs.toFixed(0)} ms`,
  );
  if (args.flags.has('all')) {
    io.out('');
    io.out(ledgerSummary(best.ledger));
    io.out('');
    io.out(ledgerTable(best.ledger, 0));
  }
  io.out(notes('assumptions', best.ledger.assumptions));
  io.out(
    wrap(
      '  - The optimum knows the whole session in advance; no online policy can be expected to reach it.',
      '    ',
    ),
  );
  return 0;
}

function regretCommand(args: Args, io: Io): number {
  checkFlags(args, [...COMMON_FLAGS, 'models', 'policy', 'horizon', 'hysteresis', 'corpus']);
  const { session, sessions, profile, assumptions } = load(args);
  const constraints = constraintsOf(args, assumptions);
  const wanted = args.flags.get('policy') ?? [...POLICY_KINDS];
  const hysteresis = countFlag(args, 'hysteresis', 0.25);
  const horizon = numberFlag(args, 'horizon', 8);
  if (!Number.isInteger(horizon) || horizon < 1) {
    throw new UsageError('--horizon must be a whole number of turns, at least 1');
  }
  const corpusPath = flag(args, 'corpus');
  const corpus =
    corpusPath === undefined
      ? sessions
      : inFile(corpusPath, () => parseTrace(readFileSync(corpusPath, 'utf8')));
  const curve = fitSurvival(
    corpus,
    profile.models.map((m) => m.tier),
  );
  const specs = wanted.map((kind): PolicySpec => {
    switch (kind) {
      case 'always-frontier':
      case 'cache-blind':
      case 'compaction-only':
        return { kind };
      case 'break-even':
        return { kind, horizon, hysteresis };
      case 'break-even-survival':
        return { kind, curve, hysteresis };
      case 'break-even-bayes':
        return { kind, hysteresis };
      default:
        throw new UsageError(`unknown policy "${kind}"; choose from ${POLICY_KINDS.join(', ')}`);
    }
  });
  const results = specs.map((spec) => regret(session, makePolicy(spec), profile, constraints));
  if (args.flags.has('json')) {
    io.out(JSON.stringify(results, null, 2));
    return 0;
  }
  const optimal = results[0]?.optimal ?? 0;
  io.out(
    `session ${session.id}: ${String(session.turns.length)} turns, profile ${profile.id} (as of ${profile.asOf})`,
  );
  io.out(`hindsight optimum ${usd(optimal, 6)}`);
  io.out('');
  io.out(
    table(
      ['policy', 'cost', 'cost / optimum', 'regret', 'switches'],
      results.map((r) => [
        r.policy,
        usd(r.cost, 6),
        r.ratio.toFixed(3),
        usd(r.regret, 6),
        r.switches,
      ]),
    ),
  );
  io.out('');
  io.out(
    wrap(
      `break-even: horizon ${String(horizon)} turns, hysteresis ${String(hysteresis)}. ` +
        `break-even-survival: run lengths fitted on ${String(curve.sessions)} session(s)` +
        (corpusPath === undefined
          ? ' of this file (in-sample; pass --corpus for a held-out fit).'
          : '.') +
        ` break-even-bayes: prior of ${String(DEFAULT_RUN_PRIOR.weight)} run of ${String(DEFAULT_RUN_PRIOR.meanRun)} turns, updated during the session; no corpus.`,
    ),
  );
  return 0;
}

function tokens(args: Args, name: string, fallback?: number): number {
  if (!args.flags.has(name)) {
    if (fallback === undefined) throw new UsageError(`--${name} is required`);
    return fallback;
  }
  const n = numberFlag(args, name, 0);
  if (!(n >= 0)) throw new UsageError(`--${name} must not be negative`);
  return n;
}

function modelRates(profile: Profile, args: Args, name: string): { id: string; rates: Rates } {
  const id = flag(args, name);
  if (id === undefined) throw new UsageError(`--${name} is required`);
  return { id, rates: ratesOf(findModel(profile, id), profile.cache, flag(args, 'lifetime')) };
}

/** "cheaper from turn 3", "cheaper from the first turn" or "never cheaper". */
const turnsText = (verb: string, n: number | null): string =>
  n === null
    ? `never ${verb}`
    : n === 1
      ? `${verb} from the first turn`
      : `${verb} from turn ${String(n)}`;

function sampleTurns(breakEven: number | null): number[] {
  const set = new Set([1, 2, 5, 10, 20, 50]);
  if (breakEven !== null) {
    set.add(breakEven);
    if (breakEven > 1) set.add(breakEven - 1);
  }
  return [...set].sort((a, b) => a - b);
}

function breakevenCommand(args: Args, io: Io): number {
  const kind = args.positional[0];
  const profile = loadProfile(flag(args, 'profile') ?? 'generic-explicit');
  const numeric = args.flags.has('numeric');
  const common = ['profile', 'lifetime', 'numeric', 'json', 'help'];
  const header = `profile ${profile.id} (as of ${profile.asOf}); costs are for the turns after the decision`;
  if (kind === 'switch') {
    checkFlags(args, [
      ...common,
      'from',
      'to',
      'prompt',
      'warm',
      'candidate-warm',
      'growth',
      'output',
    ]);
    const from = modelRates(profile, args, 'from');
    const to = modelRates(profile, args, 'to');
    const prompt = tokens(args, 'prompt');
    const growth = tokens(args, 'growth', 0);
    const state = {
      promptTokens: prompt,
      growthPerTurn: growth,
      outputPerTurn: tokens(args, 'output', 0),
      current: {
        rates: from.rates,
        warmTokens: tokens(args, 'warm', Math.max(0, prompt - growth)),
      },
    };
    const candidate = { rates: to.rates, warmTokens: tokens(args, 'candidate-warm', 0) };
    const result = switchBreakEven(state, candidate, { numeric });
    const run = (rates: Rates, warm: number, n: number): number =>
      runCost(
        rates,
        {
          promptTokens: prompt,
          warmTokens: warm,
          growthPerTurn: growth,
          outputPerTurn: state.outputPerTurn,
        },
        n,
      );
    const rows = sampleTurns(result.turns).map((n): Cell[] => {
      const stay = run(from.rates, state.current.warmTokens, n);
      const go = run(to.rates, candidate.warmTokens, n);
      const ahead = pays({ kind: 'switch', state, candidate }, n) ? to.id : from.id;
      return [n, usd(stay, 6), usd(go, 6), ahead];
    });
    if (args.flags.has('json')) {
      io.out(JSON.stringify({ kind, ...result, state, candidate }, null, 2));
      return 0;
    }
    io.out(header);
    io.out(
      wrap(
        `switching ${from.id} -> ${to.id} with a ${String(prompt)}-token prompt ` +
          `(${String(state.current.warmTokens)} warm on ${from.id}, ${String(candidate.warmTokens)} on ${to.id}): ` +
          `${turnsText('cheaper', result.turns)} (${result.method})`,
      ),
    );
    io.out('');
    io.out(table(['turns', `stay on ${from.id}`, `move to ${to.id}`, 'cheaper'], rows));
    return 0;
  }
  if (kind === 'compaction') {
    checkFlags(args, [
      ...common,
      'model',
      'prompt',
      'stable',
      'summary',
      'instruction',
      'summarizer',
    ]);
    const model = modelRates(profile, args, 'model');
    const state = {
      rates: model.rates,
      promptTokens: tokens(args, 'prompt'),
      stableTokens: tokens(args, 'stable', 0),
      summaryTokens: tokens(args, 'summary'),
      instructionTokens: tokens(args, 'instruction', 300),
      ...(args.flags.has('summarizer')
        ? { summarizer: modelRates(profile, args, 'summarizer').rates }
        : {}),
    };
    const result = compactionBreakEven(state, { numeric });
    if (args.flags.has('json')) {
      io.out(JSON.stringify({ kind, ...result, state }, null, 2));
      return 0;
    }
    io.out(header);
    io.out(
      wrap(
        `compacting ${String(state.promptTokens - state.stableTokens)} tokens of history to ${String(state.summaryTokens)} on ${model.id}: ` +
          `${turnsText('pays', result.turns)} after the compaction (${result.method})`,
      ),
    );
    io.out(
      `one-time cost ${usd(result.oneTimeCost, 6)}, then ${usd(result.savingPerTurn, 6)} saved per turn`,
    );
    return 0;
  }
  if (kind === 'fork-spec') {
    checkFlags(args, [
      ...common,
      'parent',
      'child',
      'parent-prompt',
      'task',
      'spec',
      'child-system',
      'child-system-warm',
      'growth',
      'output',
    ]);
    const parent = modelRates(profile, args, 'parent');
    const child = modelRates(profile, args, 'child');
    const state = {
      parent: parent.rates,
      child: child.rates,
      parentPromptTokens: tokens(args, 'parent-prompt'),
      taskTokens: tokens(args, 'task', 300),
      specTokens: tokens(args, 'spec'),
      childSystemTokens: tokens(args, 'child-system'),
      childSystemWarm: args.flags.has('child-system-warm'),
      growthPerTurn: tokens(args, 'growth', 0),
      outputPerTurn: tokens(args, 'output', 0),
    };
    const result = forkSpecBreakEven(state, { numeric });
    if (args.flags.has('json')) {
      io.out(JSON.stringify({ kind, ...result, state }, null, 2));
      return 0;
    }
    io.out(header);
    io.out(
      wrap(
        `a worker on a written brief (${child.id}) instead of a fork of the ${String(state.parentPromptTokens)}-token parent (${parent.id}): ` +
          `${turnsText('cheaper', result.turns)} (${result.method})`,
      ),
    );
    io.out('');
    io.out(
      table(
        ['worker turns', 'fork', 'brief', 'cheaper'],
        sampleTurns(result.turns).map((n) => {
          const f = forkCost(state, n);
          const s = specCost(state, n);
          const ahead = pays({ kind: 'fork-spec', state }, n) ? 'brief' : 'fork';
          return [n, usd(f, 6), usd(s, 6), ahead];
        }),
      ),
    );
    return 0;
  }
  throw new UsageError('breakeven needs a kind: switch, compaction or fork-spec');
}

/** Parses "90s", "20m", "1h", "1500ms" or a bare number of milliseconds. */
export function parseDuration(text: string, what: string): number {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) throw new UsageError(`${what} must be a duration such as 90s, 20m or 1h, got "${text}"`);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[m[2] ?? 'ms'] ?? 1;
  return Number(m[1]) * unit;
}

/** Parses "exponential:mean=4m", "lognormal:median=6m,sigma=1.2", "pareto:min=30s,alpha=1.1". */
export function parseGapModel(text: string): GapModel {
  const [kind, rest = ''] = text.split(':', 2);
  const params = new Map<string, string>();
  for (const part of rest.split(',')) {
    if (part === '') continue;
    const eq = part.indexOf('=');
    if (eq <= 0) throw new UsageError(`--gap-model parameter "${part}" must be name=value`);
    params.set(part.slice(0, eq), part.slice(eq + 1));
  }
  const need = (name: string): string => {
    const v = params.get(name);
    if (v === undefined) throw new UsageError(`--gap-model ${String(kind)} needs ${name}=...`);
    return v;
  };
  const positive = (name: string): number => {
    const n = Number(need(name));
    if (!(n > 0)) throw new UsageError(`--gap-model ${name} must be a positive number`);
    return n;
  };
  switch (kind) {
    case 'unknown':
      return { kind: 'unknown' };
    case 'fixed':
      return { kind: 'fixed', gapMs: parseDuration(need('gap'), 'gap') };
    case 'exponential':
      return { kind: 'exponential', meanMs: parseDuration(need('mean'), 'mean') };
    case 'lognormal':
      return {
        kind: 'lognormal',
        medianMs: parseDuration(need('median'), 'median'),
        sigma: positive('sigma'),
      };
    case 'pareto':
      return { kind: 'pareto', minMs: parseDuration(need('min'), 'min'), alpha: positive('alpha') };
    default:
      throw new UsageError(
        `unknown gap model "${String(kind)}"; use unknown, fixed, exponential, lognormal or pareto`,
      );
  }
}

function keepaliveCommand(args: Args, io: Io): number {
  checkFlags(args, [
    'profile',
    'model',
    'warm',
    'lifetime',
    'gap',
    'gap-model',
    'write-tokens',
    'margin',
    'ping-output',
    'json',
    'help',
  ]);
  const profile = loadProfile(flag(args, 'profile') ?? 'generic-explicit');
  const modelId = flag(args, 'model');
  if (modelId === undefined) throw new UsageError('--model is required');
  const model = findModel(profile, modelId);
  const lifetime = flag(args, 'lifetime') ?? profile.cache.defaultLifetime;
  const warm = tokens(args, 'warm');
  const gapText = flag(args, 'gap');
  const gapModel: GapModel =
    gapText !== undefined
      ? { kind: 'fixed', gapMs: parseDuration(gapText, '--gap') }
      : parseGapModel(flag(args, 'gap-model') ?? 'unknown');
  const state: KeepAliveState = {
    rates: ratesOf(model, profile.cache, lifetime),
    warmTokens: warm,
    ttlMs: lifetimeTtl(profile, lifetime),
    pingOutputTokens: countFlag(args, 'ping-output', 1),
    ...(args.flags.has('margin')
      ? { marginMs: parseDuration(flag(args, 'margin')!, '--margin') }
      : {}),
  };
  const e = economics(state);
  const plan = keepAlivePlan(state, gapModel);
  const known = gapModel.kind !== 'unknown';
  const alternatives: { name: string; plan: KeepAlivePlan }[] = [
    { name: 'rent-or-buy', plan: keepAlivePlan(state, gapModel, { rule: 'rent-or-buy' }) },
  ];
  const randomized = randomizedLimits(e);
  const choice =
    known && profile.cache.mode === 'explicit'
      ? chooseLifetime(
          {
            read: model.cacheRead,
            output: model.output,
            classes: profile.cache.lifetimes.map((l) => ({
              id: l.id,
              ttlMs: l.ttlMs,
              write: model.cacheWrite[l.id]!,
            })),
            writeTokens: tokens(args, 'write-tokens', warm),
            warmTokens: warm,
            pingOutputTokens: state.pingOutputTokens ?? 1,
          },
          gapModel,
        )
      : undefined;
  if (args.flags.has('json')) {
    io.out(JSON.stringify({ plan, economics: e, randomized, lifetimeChoice: choice }, null, 2));
    return 0;
  }
  io.out(
    wrap(
      `profile ${profile.id} (as of ${profile.asOf}), ${model.id}, ${String(warm)} tokens cached with lifetime ${lifetime}`,
    ),
  );
  io.out(
    wrap(
      `one ping costs ${usd(e.pingCost, 6)}, one miss costs ${usd(e.missCost, 6)}; pings go out every ${(e.intervalMs / 1_000).toFixed(0)} s`,
    ),
  );
  io.out('');
  const describe = (p: KeepAlivePlan): string =>
    p.pings === 0 ? 'do not ping; let the entry expire' : `ping at most ${String(p.pings)} time(s)`;
  io.out(`plan (${plan.rule}): ${describe(plan)}`);
  if (plan.pings > 0) {
    const times = plan.scheduleMs.slice(0, 6).map((t) => `${(t / 1_000).toFixed(0)} s`);
    io.out(
      `  at ${times.join(', ')}${plan.scheduleMs.length > 6 ? ', ...' : ''} after the last request`,
    );
  }
  if (plan.expectedCost !== undefined) {
    io.out(
      `  ${gapModel.kind === 'fixed' ? 'cost' : 'expected cost'} ${usd(plan.expectedCost, 6)}`,
    );
  }
  io.out('');
  const rows: Cell[][] = [];
  const never = known ? usd(expectedLimitCost(e, 0, gapModel), 6) : '-';
  rows.push(['never ping', 0, never, '-']);
  for (const a of alternatives) {
    rows.push([
      a.name,
      a.plan.pings,
      a.plan.expectedCost === undefined ? '-' : usd(a.plan.expectedCost, 6),
      a.plan.competitiveRatio === undefined ? '-' : a.plan.competitiveRatio.toFixed(3),
    ]);
  }
  const r = keepAlivePlan(state, gapModel, { rule: 'randomized' });
  rows.push([
    'randomized',
    `0-${String(randomized.probabilities.length - 1)}`,
    r.expectedCost === undefined ? '-' : usd(r.expectedCost, 6),
    randomized.ratio.toFixed(3),
  ]);
  if (known && gapModel.kind !== 'fixed') {
    const b = keepAlivePlan(state, gapModel, { rule: 'bayes' });
    rows.push(['bayes', b.pings, usd(b.expectedCost ?? 0, 6), '-']);
  }
  io.out(
    table(['rule', 'ping limit', known ? 'expected cost' : 'cost', 'worst case / optimum'], rows),
  );
  io.out('');
  io.out(
    wrap(
      `rent-or-buy guarantee: cost <= ${rentOrBuyLimit(e).ratio.toFixed(3)} x hindsight optimum for any gap ` +
        '(plus one ping for a request inside the safety margin).',
    ),
  );
  if (choice) {
    io.out('');
    io.out(
      table(
        ['lifetime class', 'write now', 'ping limit', 'expected total'],
        choice.alternatives.map((a) => [
          a.lifetime + (a.lifetime === choice.lifetime ? ' *' : ''),
          usd(a.writeCost, 6),
          a.plan.pings,
          usd(a.expectedCost, 6),
        ]),
      ),
    );
    io.out(
      `(* cheapest class for a write of ${String(tokens(args, 'write-tokens', warm))} tokens)`,
    );
  }
  return 0;
}

export const analysisCommands: Command[] = [
  {
    name: 'optimal',
    usage: 'optimal <trace.jsonl> [options]',
    summary: 'cheapest model per turn in hindsight (exact dynamic program)',
    options: [
      ...COMMON,
      '--models <a,b,...>      models the schedule may use (default: all of the profile)',
      '--all                   print the per-turn ledger of the optimal schedule',
    ],
    booleans: ['json', 'all'],
    run: optimalCommand,
  },
  {
    name: 'regret',
    usage: 'regret <trace.jsonl> [options]',
    summary: 'cost of online routing policies relative to the hindsight optimum',
    options: [
      ...COMMON,
      '--models <a,b,...>      models the policies and the optimum may use',
      `--policy <name>         one of ${POLICY_KINDS.join(', ')} (repeatable; default: all)`,
      '--horizon <turns>       break-even: assumed length of a stretch (default 8)',
      '--hysteresis <x>        break-even: required savings as a multiple of the re-warm cost (default 0.25)',
      '--corpus <trace.jsonl>  break-even-survival: sessions to fit run lengths on (default: this file)',
    ],
    booleans: ['json'],
    run: regretCommand,
  },
  {
    name: 'breakeven',
    usage: 'breakeven <switch|compaction|fork-spec> [options]',
    summary: 'turns until a model switch, a compaction or a spec worker pays for itself',
    options: [
      '--profile <id|path>     provider profile (default: generic-explicit)',
      '--lifetime <id>         cache lifetime class for write prices (default: the profile default)',
      '--numeric               search turn by turn instead of solving the closed form',
      '--json                  print machine-readable JSON',
      'switch:      --from <model> --to <model> --prompt <tokens> [--warm <tokens>]',
      '             [--candidate-warm <tokens>] [--growth <tokens>] [--output <tokens>]',
      'compaction:  --model <model> --prompt <tokens> --summary <tokens> [--stable <tokens>]',
      '             [--instruction <tokens>] [--summarizer <model>]',
      'fork-spec:   --parent <model> --child <model> --parent-prompt <tokens> --spec <tokens>',
      '             --child-system <tokens> [--child-system-warm] [--task <tokens>]',
      '             [--growth <tokens>] [--output <tokens>]',
    ],
    booleans: ['json', 'numeric', 'child-system-warm'],
    run: breakevenCommand,
  },
  {
    name: 'keepalive',
    usage: 'keepalive --model <model> --warm <tokens> [options]',
    summary: 'whether and how long to keep a cached prefix alive across an idle gap',
    options: [
      '--profile <id|path>     provider profile (default: generic-explicit)',
      '--model <model>         model whose cache is at stake',
      '--warm <tokens>         tokens of the cached prefix',
      '--lifetime <id>         lifetime class of the entry (default: the profile default)',
      '--gap <duration>        the gap is known, e.g. 20m: plan the hindsight optimum',
      '--gap-model <spec>      unknown (default), exponential:mean=4m, lognormal:median=6m,sigma=1.2,',
      '                        pareto:min=30s,alpha=1.1',
      '--write-tokens <n>      tokens the request writes, for the lifetime-class choice (default: --warm)',
      '--margin <duration>     send pings this long before expiry (default 5s)',
      '--ping-output <tokens>  output tokens billed per ping (default 1)',
      '--json                  print machine-readable JSON',
    ],
    booleans: ['json'],
    run: keepaliveCommand,
  },
];
