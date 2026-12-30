/**
 * CLI commands. Each one parses its flags, calls the library and prints plain text or JSON.
 */
import { readFileSync } from 'node:fs';
import { UsageError, type Args, type Io } from './args.js';
import { ledgerSummary, ledgerTable, notes, table, type Cell } from './format.js';
import { reconcile, replay } from './ledger.js';
import { listProfiles, loadProfile } from './profile.js';
import { TraceError } from './prefix.js';
import { parseTrace } from './trace.js';
import type { Assumptions, Profile, Session } from './types.js';

export interface Command {
  name: string;
  usage: string;
  summary: string;
  options: string[];
  booleans: string[];
  run: (args: Args, io: Io) => number;
}

const COMMON = [
  '--profile <id|path>     provider profile (default: generic-explicit; see "warm-prefix profiles")',
  '--session <id>          session to use when the trace file holds several (default: the first)',
  '--alias <from=to>       map a model name in the trace to a model of the profile (repeatable)',
  '--lifetime <id>         use this cache lifetime class for every write',
  '--placement <mode>      anchored (default) or tail; see docs/DESIGN.md',
  '--json                  print machine-readable JSON instead of text',
];

export function flag(args: Args, name: string): string | undefined {
  const v = args.flags.get(name);
  return v?.[v.length - 1];
}

export function numberFlag(args: Args, name: string, fallback: number): number {
  const v = flag(args, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number, got "${v}"`);
  return n;
}

export function checkFlags(args: Args, allowed: readonly string[]): void {
  for (const name of args.flags.keys()) {
    if (!allowed.includes(name)) throw new UsageError(`unknown option --${name}`);
  }
}

const COMMON_FLAGS = ['profile', 'session', 'alias', 'lifetime', 'placement', 'json', 'help'];

export interface Loaded {
  session: Session;
  sessions: Session[];
  profile: Profile;
  assumptions: Assumptions;
}

/** Reads the trace named by the first positional argument and the options every command shares. */
export function load(args: Args): Loaded {
  const path = args.positional[0];
  if (path === undefined) throw new UsageError('missing trace file');
  const sessions = parseTrace(readFileSync(path, 'utf8'));
  const wanted = flag(args, 'session');
  const session = wanted === undefined ? sessions[0]! : sessions.find((s) => s.id === wanted);
  if (!session) {
    throw new TraceError(
      `no session "${String(wanted)}" in ${path}; it holds: ${sessions.map((s) => s.id).join(', ')}`,
    );
  }
  const profile = loadProfile(flag(args, 'profile') ?? 'generic-explicit');
  const assumptions: Assumptions = {};
  const aliases = args.flags.get('alias');
  if (aliases) {
    assumptions.modelAliases = {};
    for (const a of aliases) {
      const eq = a.indexOf('=');
      if (eq <= 0) throw new UsageError(`--alias expects from=to, got "${a}"`);
      assumptions.modelAliases[a.slice(0, eq)] = a.slice(eq + 1);
    }
  }
  const lifetime = flag(args, 'lifetime');
  if (lifetime !== undefined) assumptions.lifetime = lifetime;
  const placement = flag(args, 'placement');
  if (placement !== undefined) {
    if (placement !== 'anchored' && placement !== 'tail')
      throw new UsageError('--placement must be anchored or tail');
    assumptions.placement = placement;
  }
  return { session, sessions, profile, assumptions };
}

function replayCommand(args: Args, io: Io): number {
  checkFlags(args, [...COMMON_FLAGS, 'all']);
  const { session, profile, assumptions } = load(args);
  const ledger = replay(session, profile, assumptions);
  if (args.flags.has('json')) {
    io.out(JSON.stringify(ledger, null, 2));
    return 0;
  }
  io.out(ledgerSummary(ledger));
  io.out('');
  io.out(ledgerTable(ledger, args.flags.has('all') ? 0 : 40));
  io.out('');
  io.out(
    '(* marks a model switch; "ttl left" is the remaining lifetime of the warm prefix after the turn)',
  );
  io.out(notes('assumptions', ledger.assumptions));
  if (ledger.warnings.length > 0) io.out(notes('warnings', ledger.warnings));
  return 0;
}

function reconcileCommand(args: Args, io: Io): number {
  checkFlags(args, [...COMMON_FLAGS, 'all']);
  const { session, profile, assumptions } = load(args);
  const result = reconcile(session, profile, assumptions);
  if (args.flags.has('json')) {
    io.out(
      JSON.stringify(
        {
          compared: result.compared,
          matched: result.matched,
          missing: result.missing,
          rows: result.rows,
        },
        null,
        2,
      ),
    );
    return result.compared === result.matched ? 0 : 1;
  }
  const showAll = args.flags.has('all');
  const rows: Cell[][] = [];
  for (const r of result.rows) {
    if (!r.reported || !r.delta) {
      if (showAll) rows.push([r.index, r.model, 'no usage recorded', '', '', '', '']);
      continue;
    }
    if (r.match && !showAll) continue;
    const pair = (expected: number, delta: number): string =>
      delta === 0
        ? String(expected)
        : `${String(expected)} -> ${String(expected + delta)} (${delta > 0 ? '+' : ''}${String(delta)})`;
    rows.push([
      r.index,
      r.model,
      r.match ? 'ok' : 'DIFF',
      pair(r.expected.inputTokens, r.delta.inputTokens),
      pair(r.expected.cacheWriteTokens, r.delta.cacheWriteTokens),
      pair(r.expected.cacheReadTokens, r.delta.cacheReadTokens),
      pair(r.expected.outputTokens, r.delta.outputTokens),
    ]);
  }
  io.out(
    `session ${session.id} against profile ${profile.id} (as of ${profile.asOf}): ` +
      `${String(result.matched)} of ${String(result.compared)} turns with reported usage match` +
      (result.missing > 0 ? `, ${String(result.missing)} turns carry no usage` : ''),
  );
  if (rows.length > 0) {
    io.out('');
    io.out(
      table(['turn', 'model', 'status', 'input', 'cache write', 'cache read', 'output'], rows),
    );
    io.out('');
    io.out('(cells read "predicted -> reported (difference)" where the two disagree)');
  }
  return result.compared === result.matched ? 0 : 1;
}

function profilesCommand(args: Args, io: Io): number {
  checkFlags(args, ['json', 'help']);
  const profiles = listProfiles().map((id) => loadProfile(id));
  if (args.flags.has('json')) {
    io.out(JSON.stringify(profiles, null, 2));
    return 0;
  }
  io.out(
    table(
      ['profile', 'as of', 'kind', 'cache', 'models'],
      profiles.map((p) => [
        p.id,
        p.asOf,
        p.synthetic ? 'synthetic' : 'recorded',
        `${p.cache.mode}, ${p.cache.lifetimes.map((l) => l.id).join('/')}`,
        p.models.map((m) => m.id).join(', '),
      ]),
    ),
  );
  io.out('');
  io.out('Prices are a snapshot at the as-of date. Check the provider before relying on them.');
  return 0;
}

export const commands: Command[] = [
  {
    name: 'replay',
    usage: 'replay <trace.jsonl> [options]',
    summary: 'price a recorded session turn by turn, with exact cache accounting',
    options: [
      ...COMMON,
      '--all                   print every turn instead of the first and last 20',
    ],
    booleans: ['json', 'all'],
    run: replayCommand,
  },
  {
    name: 'reconcile',
    usage: 'reconcile <trace.jsonl> [options]',
    summary: 'compare predicted token usage with provider-reported usage, turn by turn',
    options: [...COMMON, '--all                   list matching turns too'],
    booleans: ['json', 'all'],
    run: reconcileCommand,
  },
  {
    name: 'profiles',
    usage: 'profiles [--json]',
    summary: 'list the provider profiles shipped with the package',
    options: ['--json                  print the full profiles as JSON'],
    booleans: ['json'],
    run: profilesCommand,
  },
];
