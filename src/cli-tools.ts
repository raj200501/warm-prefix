/**
 * CLI commands that produce files: synth and import (traces), report (HTML), bench
 * (experiment results).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { IMPORT_FORMATS, importUsageLog, type ImportFormat } from './adapters.js';
import { UsageError, type Args, type Io } from './args.js';
import {
  environmentLine,
  EXPERIMENT_IDS,
  experimentMarkdown,
  runBench,
  type BenchEnvironment,
  type BenchReport,
} from './bench.js';
import {
  checkFlags,
  COMMON,
  COMMON_FLAGS,
  flag,
  inFile,
  load,
  numberFlag,
  type Command,
} from './commands.js';
import { fitSurvival } from './estimator.js';
import { usd, wrap } from './format.js';
import { replay } from './ledger.js';
import { optimalSchedule } from './optimal.js';
import { makePolicy, runPolicy, type PolicySpec } from './policy.js';
import { renderReport, type ReportRow } from './report.js';
import { SCENARIO_NAMES, SCENARIOS, synthesize, type ScenarioName } from './synth.js';
import { serializeTrace } from './trace.js';

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function synthCommand(args: Args, io: Io): number {
  checkFlags(args, ['scenario', 'seed', 'sessions', 'model', 'out', 'help']);
  const scenario = flag(args, 'scenario') ?? 'interactive';
  if (!(SCENARIO_NAMES as string[]).includes(scenario)) {
    throw new UsageError(
      `unknown scenario "${scenario}"; choose from ${SCENARIO_NAMES.join(', ')}`,
    );
  }
  const seed = numberFlag(args, 'seed', 1);
  const count = numberFlag(args, 'sessions', 1);
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(count) || count < 1) {
    throw new UsageError('--seed and --sessions must be whole numbers, --sessions at least 1');
  }
  const model = flag(args, 'model');
  const sessions = synthesize({
    scenario: scenario as ScenarioName,
    seed,
    sessions: count,
    ...(model === undefined ? {} : { model }),
  });
  const text = serializeTrace(sessions);
  const out = flag(args, 'out');
  if (out === undefined) {
    io.out(text.trimEnd());
    return 0;
  }
  write(out, text);
  const turns = sessions.reduce((n, s) => n + s.turns.length, 0);
  io.out(
    `wrote ${String(sessions.length)} synthetic session(s), ${String(turns)} turns, to ${out} (scenario ${scenario}, seed ${String(seed)})`,
  );
  return 0;
}

function importCommand(args: Args, io: Io): number {
  checkFlags(args, ['format', 'session-id', 'input-excludes-cache', 'out', 'help']);
  const path = args.positional[0];
  if (path === undefined) throw new UsageError('missing log file');
  const format = flag(args, 'format');
  if (format === undefined || !(IMPORT_FORMATS as readonly string[]).includes(format)) {
    throw new UsageError(`--format must be one of ${IMPORT_FORMATS.join(', ')}`);
  }
  const sessionId = flag(args, 'session-id');
  const result = inFile(path, () =>
    importUsageLog(readFileSync(path, 'utf8'), format as ImportFormat, {
      ...(sessionId === undefined ? {} : { sessionId }),
      inputIncludesCache: !args.flags.has('input-excludes-cache'),
    }),
  );
  const text = serializeTrace(result.sessions);
  const summary =
    `${String(result.records)} request(s) in ${String(result.sessions.length)} session(s); ` +
    `${String(result.skipped)} entries without usage skipped, ${String(result.merged)} repeated or aggregate entries merged, ` +
    `${String(result.rewrites)} prompt rewrite(s) inferred`;
  const out = flag(args, 'out');
  if (out === undefined) {
    io.out(text.trimEnd());
    io.err(wrap(summary));
    return 0;
  }
  write(out, text);
  io.out(wrap(`wrote ${out}: ${summary}`));
  return 0;
}

function reportCommand(args: Args, io: Io): number {
  checkFlags(args, [...COMMON_FLAGS, 'out', 'models', 'title']);
  const { session, sessions, profile, assumptions } = load(args);
  const out = flag(args, 'out') ?? 'warm-prefix-report.html';
  const models = flag(args, 'models');
  const constraints =
    models === undefined ? assumptions : { ...assumptions, models: models.split(',') };
  const ledger = replay(session, profile, assumptions);
  const best = optimalSchedule(session, profile, constraints);
  const curve = fitSurvival(
    sessions,
    profile.models.map((m) => m.tier),
  );
  const specs: PolicySpec[] = [
    { kind: 'always-frontier' },
    { kind: 'cache-blind' },
    { kind: 'compaction-only' },
    { kind: 'break-even' },
    { kind: 'break-even-survival', curve },
    { kind: 'break-even-bayes' },
  ];
  // The optimum and the policies choose models only; say so when the recording has pings.
  const pings = ledger.keepAlives.length > 0 ? ', without keep-alive pings' : '';
  const comparisons: ReportRow[] = [
    {
      label: 'hindsight optimum',
      total: best.total,
      switches: best.ledger.switches,
      note: `cheapest model per turn, knowing the whole session${pings}`,
    },
    ...specs.map((spec): ReportRow => {
      const run = runPolicy(session, makePolicy(spec), profile, constraints);
      return {
        label: `policy: ${run.policy}`,
        total: run.ledger.totals.total,
        switches: run.ledger.switches,
        note:
          (spec.kind === 'break-even-survival'
            ? 'online; run lengths fitted on the sessions of this file'
            : 'online') + pings,
      };
    }),
  ];
  const html = renderReport({
    title: flag(args, 'title') ?? `warm-prefix report: ${session.id}`,
    ledger,
    alternative: { label: 'hindsight optimum', ledger: best.ledger },
    comparisons,
    models: profile.models.map((m) => m.id),
    generatedAt: new Date().toISOString().slice(0, 10),
  });
  write(out, html);
  io.out(
    `wrote ${out}: ${String(ledger.turns.length)} turns, recorded ${usd(ledger.totals.total)}, hindsight optimum ${usd(best.total)}`,
  );
  return 0;
}

/** What the index needs to know about a result file that is already in the directory. */
interface IndexEntry {
  id: string;
  title: string;
  seconds: number;
  environment: BenchEnvironment;
}

/** Reads the E<n>.json files of a results directory, in experiment order. */
function resultsIn(dir: string): IndexEntry[] {
  const entries: IndexEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!/^E\d+\.json$/.test(name)) continue;
    try {
      const raw = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<IndexEntry>;
      if (
        typeof raw.id === 'string' &&
        typeof raw.title === 'string' &&
        typeof raw.seconds === 'number' &&
        typeof raw.environment === 'object' &&
        raw.environment !== null
      ) {
        entries.push(raw as IndexEntry);
      }
    } catch {
      // Not a result file of this program: leave it alone and out of the index.
    }
  }
  return entries.sort((x, y) => Number(x.id.slice(1)) - Number(y.id.slice(1)));
}

/**
 * Writes one Markdown and one JSON file per experiment and the index of the directory. The
 * index lists every result in the directory, so regenerating one experiment keeps the others.
 */
export function writeBench(report: BenchReport, dir: string): string[] {
  const files: string[] = [];
  const env = report.environment;
  for (const x of report.experiments) {
    const md = join(dir, `${x.id}.md`);
    const json = join(dir, `${x.id}.json`);
    write(md, experimentMarkdown(x, env));
    write(json, JSON.stringify({ environment: env, ...x }, null, 2) + '\n');
    files.push(md, json);
  }
  const all = resultsIn(dir);
  const oneRun = all.every((x) => JSON.stringify(x.environment) === JSON.stringify(env));
  const index = [
    '# Experiment results',
    '',
    'Simulations on synthetic sessions under the stated profiles. Nothing here was measured',
    'against a provider. Each file states its setup and the command that regenerates it.',
    '',
    oneRun
      ? environmentLine(env)
      : 'The files come from different runs; each states its own date and machine.',
    '',
    `| experiment | what it shows | seconds |${oneRun ? '' : ' run |'}`,
    `| --- | --- | --- |${oneRun ? '' : ' --- |'}`,
    ...all.map(
      (x) =>
        `| [${x.id}](${x.id}.md) | ${x.title} | ${x.seconds.toFixed(1)} |` +
        (oneRun
          ? ''
          : ` ${x.environment.date}, seed ${String(x.environment.seed)}, ${x.environment.mode} run |`),
    ),
    '',
  ].join('\n');
  write(join(dir, 'README.md'), index);
  files.push(join(dir, 'README.md'));
  return files;
}

function benchCommand(args: Args, io: Io): number {
  checkFlags(args, ['smoke', 'out', 'only', 'seed', 'json', 'help']);
  const smoke = args.flags.has('smoke');
  const only = flag(args, 'only')
    ?.split(',')
    .map((s) => s.trim().toUpperCase());
  for (const id of only ?? []) {
    if (!EXPERIMENT_IDS.includes(id)) {
      throw new UsageError(`unknown experiment "${id}"; choose from ${EXPERIMENT_IDS.join(', ')}`);
    }
  }
  const seed = numberFlag(args, 'seed', 1);
  const dir = flag(args, 'out') ?? (smoke ? 'bench/smoke-results' : 'bench/results');
  const report = runBench({
    smoke,
    seed,
    ...(only === undefined ? {} : { only }),
    log: (line) => {
      io.err(line);
    },
  });
  if (args.flags.has('json')) {
    io.out(JSON.stringify(report, null, 2));
    return 0;
  }
  const files = writeBench(report, dir);
  io.out(environmentLine(report.environment));
  for (const x of report.experiments) {
    io.out('');
    io.out(`${x.id}. ${x.title}`);
    for (const f of x.findings) io.out(`  - ${f}`);
  }
  io.out('');
  io.out(`wrote ${String(files.length)} files to ${dir}`);
  return 0;
}

export const toolCommands: Command[] = [
  {
    name: 'synth',
    usage: 'synth [--scenario <name>] [--seed <n>] [--sessions <n>] [--out <file>]',
    summary: 'generate synthetic sessions from a seed (labelled synthetic)',
    options: [
      `--scenario <name>       ${SCENARIO_NAMES.map((n) => `${n}: ${SCENARIOS[n].description}`).join('\n                          ')}`,
      '--seed <n>              seed; the same seed gives the same sessions (default 1)',
      '--sessions <n>          main sessions to generate (default 1); workers come on top',
      '--model <id>            model name recorded on every turn (default syn-large)',
      '--out <file>            write the trace there instead of printing it',
    ],
    booleans: [],
    run: synthCommand,
  },
  {
    name: 'import',
    usage: 'import <log> --format <name> [--out trace.jsonl]',
    summary: 'convert a provider usage log (JSON Lines or JSON) to a trace',
    options: [
      '--format <name>         messages: input_tokens, cache_creation_input_tokens, cache_read_input_tokens',
      '                        chat: prompt_tokens with prompt_tokens_details.cached_tokens',
      '                        responses: input_tokens with input_tokens_details.cached_tokens',
      '                        converse: inputTokens, cacheWriteInputTokens, cacheReadInputTokens',
      '                        generate: usageMetadata with promptTokenCount, cachedContentTokenCount',
      '                        otel: OpenTelemetry GenAI spans (OTLP/JSON export or one span per line)',
      '--session-id <id>       session id for entries that carry none (default imported)',
      '--input-excludes-cache  otel: gen_ai.usage.input_tokens does not include cached tokens',
      '--out <file>            write the trace there instead of printing it',
    ],
    booleans: ['input-excludes-cache'],
    run: importCommand,
  },
  {
    name: 'report',
    usage: 'report <trace.jsonl> [--out report.html] [options]',
    summary: 'write a self-contained HTML report: cost per turn and cache-state timeline',
    options: [
      ...COMMON.filter((o) => !o.startsWith('--json')),
      '--out <file>            output file (default warm-prefix-report.html)',
      '--models <a,b,...>      models the optimum and the policies may use',
      '--title <text>          report title',
    ],
    booleans: [],
    run: reportCommand,
  },
  {
    name: 'bench',
    usage: 'bench [--smoke] [--only E1,E2] [--seed <n>] [--out <dir>]',
    summary: 'regenerate the experiments E1-E8 into bench/results',
    options: [
      '--smoke                 small sizes: checks that every experiment runs (about 10 s)',
      `--only <ids>            comma-separated subset of ${EXPERIMENT_IDS.join(', ')}`,
      '--seed <n>              seed of the synthetic corpus (default 1)',
      '--out <dir>             output directory (default bench/results, or bench/smoke-results with --smoke)',
      '--json                  print the results as JSON instead of writing files',
    ],
    booleans: ['smoke', 'json'],
    run: benchCommand,
  },
];
