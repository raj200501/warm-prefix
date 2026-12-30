/**
 * End-to-end: the built command line program, run as a child process the way `npx warm-prefix`
 * runs it. Exit codes, the split between stdout and stderr, and files written are all checked
 * on the artifact users get, not on the sources.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTrace } from '../src/index.js';

/** Output with every run of white space as one blank, so a wrapped line reads as one. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = join(root, 'dist', 'cli.js');
const fixtures = join(root, 'test', 'fixtures');
const detour = join(root, 'examples', 'traces', 'detour.jsonl');

interface Result {
  code: number | null;
  out: string;
  err: string;
}

function run(...argv: string[]): Result {
  const r = spawnSync(process.execPath, [cli, ...argv], { cwd: root, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

let dir = '';
beforeAll(() => {
  // Always rebuild, so the program under test is the current sources.
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { cwd: root });
  dir = mkdtempSync(join(tmpdir(), 'warm-prefix-e2e-'));
}, 120_000);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('built cli: basics', () => {
  it('prints its version and lists every command', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      version: string;
      bin: Record<string, string>;
    };
    expect(pkg.bin['warm-prefix']).toBe('dist/cli.js');
    expect(readFileSync(cli, 'utf8').startsWith('#!/usr/bin/env node')).toBe(true);
    expect(run('--version')).toEqual({ code: 0, out: `${pkg.version}\n`, err: '' });
    const help = run('--help');
    expect(help.code).toBe(0);
    for (const name of [
      'replay',
      'reconcile',
      'profiles',
      'optimal',
      'regret',
      'breakeven',
      'keepalive',
      'synth',
      'import',
      'report',
      'bench',
    ]) {
      expect(help.out).toMatch(new RegExp(`^  ${name}\\s`, 'm'));
      expect(run(name, '--help').out).toContain(`usage: warm-prefix ${name}`);
    }
  });

  it('exits 2 on a usage error, with the usage on stderr and nothing on stdout', () => {
    const none = run();
    expect(none.code).toBe(2);
    const unknown = run('frobnicate');
    expect(unknown.code).toBe(2);
    expect(unknown.out).toBe('');
    expect(unknown.err).toContain('unknown command "frobnicate"');
    const flag = run('replay', detour, '--no-such-flag');
    expect(flag.code).toBe(2);
    expect(flag.err).toContain('usage: warm-prefix replay');
    expect(run('replay').code).toBe(2);
  });

  it('exits 1 on bad input, with one line and no stack trace', () => {
    const broken = join(dir, 'broken.jsonl');
    const lines = readFileSync(detour, 'utf8').split('\n');
    lines[2] = lines[2]!.slice(0, 40);
    writeFileSync(broken, lines.join('\n'));
    const bad = run('replay', broken);
    expect(bad.code).toBe(1);
    expect(bad.out).toBe('');
    expect(bad.err.startsWith(`error: ${broken}: line 3: not valid JSON`)).toBe(true);
    expect(bad.err.trim().split('\n')).toHaveLength(1);

    const missing = run('replay', join(dir, 'nowhere.jsonl'));
    expect(missing.code).toBe(1);
    expect(missing.err).toMatch(/^error: cannot read .*nowhere\.jsonl/);

    const empty = join(dir, 'empty.jsonl');
    writeFileSync(empty, '\n');
    expect(run('replay', empty)).toEqual({
      code: 1,
      out: '',
      err: `error: ${empty}: trace holds no session header\n`,
    });

    const model = run('replay', detour, '--profile', 'generic-automatic');
    expect(model.code).toBe(1);
    expect(model.err).toMatch(
      /^error: unknown model "syn-large": profile "generic-automatic" has /,
    );
    expect(model.err).toContain('--alias from=to');

    const profile = run('replay', detour, '--profile', 'no-such-profile');
    expect(profile.code).toBe(1);
    expect(profile.err).toContain('shipped profiles are: ');
  });
});

describe('built cli: output to a pipe', () => {
  it('stops quietly when the reader of its output goes away', () => {
    const trace = join(dir, 'long.jsonl');
    expect(run('synth', '--scenario', 'implementation', '--seed', '7', '--out', trace).code).toBe(
      0,
    );
    // `warm-prefix replay ... | head -n 3`: head exits after three lines and closes the pipe.
    const piped = spawnSync(
      'sh',
      ['-c', `"${process.execPath}" "${cli}" replay "${trace}" | head -n 3`],
      { cwd: root, encoding: 'utf8' },
    );
    expect(piped.stderr).toBe('');
    expect(piped.stdout.trimEnd().split('\n')).toHaveLength(3);
    expect(piped.status).toBe(0);
  });
});

describe('built cli: a session from generation to report', () => {
  it('generates, prices, schedules and reports one session', () => {
    const trace = join(dir, 'session.jsonl');
    const synth = run('synth', '--scenario', 'interactive', '--seed', '11', '--out', trace);
    expect(synth.code).toBe(0);
    const session = parseTrace(readFileSync(trace, 'utf8'))[0]!;
    expect(session.meta?.['synthetic']).toBe(true);

    const replayed = run('replay', trace, '--json');
    expect(replayed.code).toBe(0);
    const ledger = JSON.parse(replayed.out) as {
      turns: unknown[];
      totals: Record<string, number>;
    };
    expect(ledger.turns).toHaveLength(session.turns.length);
    expect(Number.isSafeInteger(ledger.totals['total'])).toBe(true);

    const best = run('optimal', trace, '--json');
    expect(best.code).toBe(0);
    const optimum = JSON.parse(best.out) as {
      recordedTotal: number;
      optimalTotal: number;
      assignment: string[];
    };
    expect(optimum.assignment).toHaveLength(session.turns.length);
    expect(optimum.recordedTotal).toBe(ledger.totals['total']);
    expect(optimum.optimalTotal).toBeLessThanOrEqual(optimum.recordedTotal);

    const regret = run('regret', trace, '--json');
    expect(regret.code).toBe(0);
    const rows = JSON.parse(regret.out) as { policy: string; optimal: number; ratio: number }[];
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.every((r) => r.ratio >= 1 && r.optimal === optimum.optimalTotal)).toBe(true);

    const html = join(dir, 'report.html');
    const report = run('report', trace, '--out', html);
    expect(report.code).toBe(0);
    const page = readFileSync(html, 'utf8');
    expect(page.toLowerCase().startsWith('<!doctype html>')).toBe(true);
    // Self-contained: no script, style sheet, image or font is fetched from anywhere.
    expect(page).not.toMatch(/<(script|img|iframe)[^>]*\ssrc\s*=/i);
    expect(page).not.toMatch(/<link\b/i);
    expect(page).not.toMatch(/@import|url\(\s*['"]?(https?:)?\/\//i);
    expect(page).toContain(session.id);
  });

  it('prints the same text for the same input, run after run', () => {
    const a = run('replay', detour);
    const b = run('replay', detour);
    expect(a.code).toBe(0);
    expect(a.out).toBe(b.out);
    expect(a.out).toContain('profile generic-explicit (as of ');
  });

  it('answers the closed-form questions without a trace', () => {
    const sw = run(
      'breakeven',
      'switch',
      '--from',
      'syn-large',
      '--to',
      'syn-small',
      '--prompt',
      '60000',
      '--json',
    );
    expect(sw.code).toBe(0);
    expect(JSON.parse(sw.out)).toMatchObject({ kind: 'switch', method: 'closed-form', turns: 1 });
    expect(run('breakeven', 'switch', '--from', 'syn-large', '--to', 'syn-small').code).toBe(2);
    const ka = run('keepalive', '--model', 'syn-large', '--warm', '120000');
    expect(ka.code).toBe(0);
    expect(ka.out).toMatch(/ping/i);
    const profiles = run('profiles', '--json');
    expect(profiles.code).toBe(0);
    const list = JSON.parse(profiles.out) as { id: string; asOf: string }[];
    expect(list.map((p) => p.id)).toContain('generic-explicit');
    expect(list.every((p) => /^\d{4}-\d{2}-\d{2}$/.test(p.asOf))).toBe(true);
  });
});

describe('built cli: provider logs', () => {
  it('imports a messages-style log to a file and reconciles it', () => {
    const out = join(dir, 'messages.jsonl');
    const imported = run(
      'import',
      join(fixtures, 'usage-messages.jsonl'),
      '--format',
      'messages',
      '--out',
      out,
    );
    expect(imported.code).toBe(0);
    expect(flat(imported.out)).toContain(
      '8 request(s) in 1 session(s); 3 entries without usage skipped, 1 repeated or aggregate entries merged, 1 prompt rewrite(s) inferred',
    );
    const reconciled = run('reconcile', out);
    expect(reconciled.code).toBe(0);
    expect(flat(reconciled.out)).toContain('8 of 8 turns with reported usage match');
  });

  it('writes the trace to stdout and the summary to stderr when no file is named', () => {
    const imported = run('import', join(fixtures, 'usage-chat.jsonl'), '--format', 'chat');
    expect(imported.code).toBe(0);
    expect(imported.err).toContain('5 request(s) in 1 session(s)');
    const sessions = parseTrace(imported.out);
    expect(sessions).toHaveLength(1);
    const out = join(dir, 'chat.jsonl');
    writeFileSync(out, imported.out);
    const reconciled = run('reconcile', out, '--profile', 'generic-automatic');
    expect(reconciled.code).toBe(0);
    expect(flat(reconciled.out)).toContain('5 of 5 turns with reported usage match');
  });

  it('imports OpenTelemetry spans to the same turns as the messages log', () => {
    const spans = run('import', join(fixtures, 'usage-otel.json'), '--format', 'otel');
    const messages = run('import', join(fixtures, 'usage-messages.jsonl'), '--format', 'messages');
    expect(spans.code).toBe(0);
    const turns = (text: string) =>
      parseTrace(text)[0]!.turns.map((t) => [t.model, t.keep, t.append, t.usage]);
    expect(turns(spans.out)).toEqual(turns(messages.out));
  });

  it('rejects an unknown format and a log in the wrong format', () => {
    const bad = run('import', join(fixtures, 'usage-chat.jsonl'), '--format', 'csv');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain(
      '--format must be one of messages, chat, responses, converse, generate, otel',
    );
    const wrong = run('import', join(fixtures, 'usage-chat.jsonl'), '--format', 'otel');
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain('is --format otel the right format?');
    expect(run('import', '--format', 'chat').code).toBe(2);
  });

  it('exits 1 from reconcile when the provider billed something else', () => {
    const miss = run('reconcile', join(fixtures, 'reconcile-explicit-miss.jsonl'));
    expect(miss.code).toBe(1);
    expect(miss.out).toContain('DIFF');
    expect(miss.out).toContain('predicted -> reported (difference)');
  });
});

describe('built cli: experiments and examples', () => {
  it('runs one experiment at smoke size into a directory of its own', () => {
    const out = join(dir, 'bench');
    const bench = run('bench', '--smoke', '--only', 'E3', '--out', out);
    expect(bench.code).toBe(0);
    expect(existsSync(join(out, 'E3.md'))).toBe(true);
    const result = JSON.parse(readFileSync(join(out, 'E3.json'), 'utf8')) as { id: string };
    expect(result.id).toBe('E3');
    expect(readFileSync(join(out, 'E3.md'), 'utf8')).toMatch(/synthetic/i);
  });

  it('runs the library example against the built package', () => {
    const r = spawnSync(process.execPath, [join(root, 'examples', 'demo.mjs')], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toMatch(/optimum/i);
  });

  it('runs the mock harness: its live bill, the replayed trace and the shipped trace agree', () => {
    const out = join(dir, 'harness.jsonl');
    const r = spawnSync(process.execPath, [join(root, 'examples', 'harness.mjs'), '--out', out], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('identical on every request and ping');
    expect(r.stdout.split('\n').filter((line) => line.length > 88)).toEqual([]);
    expect(r.stdout).toMatch(/35\/35 +turns match/);
    expect(r.stdout).not.toContain('DIFFERS');
    // The run is deterministic, and examples/traces/harness.jsonl is its trace.
    const shipped = join(root, 'examples', 'traces', 'harness.jsonl');
    expect(readFileSync(out, 'utf8')).toBe(readFileSync(shipped, 'utf8'));

    // The command line program reads the pings back and prices them.
    const replayed = run('replay', shipped, '--json');
    expect(replayed.code).toBe(0);
    const ledger = JSON.parse(replayed.out) as {
      keepAlives: { model: string; total: number }[];
      totals: { total: number; keepAlive: number };
    };
    expect(ledger.keepAlives).toHaveLength(16);
    expect(ledger.totals.keepAlive).toBe(ledger.keepAlives.reduce((n, k) => n + k.total, 0));
    expect(r.stdout).toContain(`$${(ledger.totals.total / 1e12).toFixed(4)}`);
    const table = run('replay', shipped, '--all');
    expect(table.out).toContain('+ keep-alive $0.5214 (16 pings)');
    expect(table.out.split('\n').filter((l) => /^ +ping syn-/.test(l))).toHaveLength(16);
    expect(flat(run('reconcile', shipped).out)).toContain(
      '35 of 35 turns with reported usage match',
    );
  });
});
