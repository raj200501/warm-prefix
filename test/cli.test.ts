import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import type { Ledger } from '../src/index.js';

/** Output with every run of white space as one blank, so a wrapped line reads as one. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

const fixtures = new URL('./fixtures/', import.meta.url).pathname;
const examples = new URL('../examples/traces/', import.meta.url).pathname;

function run(...argv: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('cli: replay and reconcile', () => {
  it('prints a per-turn ledger with the total and the assumptions', () => {
    const r = run('replay', `${examples}detour.jsonl`);
    expect(r.code).toBe(0);
    expect(r.out).toContain('session detour: 8 turns, 3 model switches');
    expect(r.out).toContain('total $0.132887');
    expect(r.out).toContain('assumptions:');
    expect(flat(r.out)).toContain('as of 2026-12-30 (synthetic profile)');
  });

  it('emits the ledger as JSON', () => {
    const r = run('replay', `${examples}detour.jsonl`, '--json');
    const ledger = JSON.parse(r.out) as Ledger;
    expect(ledger.totals.total).toBe(132_887_000_000);
    expect(ledger.turns).toHaveLength(8);
  });

  it('exits 0 when usage reconciles and 1 with a per-turn difference when it does not', () => {
    expect(run('reconcile', `${fixtures}reconcile-explicit.jsonl`).code).toBe(0);
    const bad = run('reconcile', `${fixtures}reconcile-explicit-miss.jsonl`);
    expect(bad.code).toBe(1);
    expect(flat(bad.out)).toContain('7 of 8 turns with reported usage match');
    expect(bad.out).toContain('4550 -> 0 (-4550)');
  });

  it('explains unknown models and offers the alias option', () => {
    const r = run('replay', `${examples}detour.jsonl`, '--profile', 'generic-automatic');
    expect(r.code).toBe(1);
    expect(r.err).toContain('unknown model "syn-large"');
    expect(r.err).toContain('--alias from=to');
    const ok = run(
      'replay',
      `${examples}detour.jsonl`,
      '--profile',
      'generic-automatic',
      '--alias',
      'syn-large=syn-auto-large',
      '--alias',
      'syn-medium=syn-auto-medium',
    );
    expect(ok.code).toBe(0);
  });

  it('reports usage errors with exit code 2 and file errors with exit code 1', () => {
    expect(run().code).toBe(2);
    expect(run('frobnicate').code).toBe(2);
    expect(run('replay').code).toBe(2);
    expect(run('replay', `${examples}detour.jsonl`, '--nope').code).toBe(2);
    expect(run('replay', `${examples}detour.jsonl`, '--profile').code).toBe(2);
    const missing = run('replay', '/nonexistent/trace.jsonl');
    expect(missing.code).toBe(1);
    expect(missing.err).toContain('cannot read');
    expect(run('replay', `${examples}detour.jsonl`, '--profile', 'no-such-profile').code).toBe(1);
    expect(run('replay', `${examples}detour.jsonl`, '--session', 'nope').err).toContain(
      'no session "nope"',
    );
  });

  it('lists shipped profiles with their as-of dates', () => {
    const r = run('profiles');
    expect(r.code).toBe(0);
    expect(r.out).toContain('generic-explicit');
    expect(r.out).toContain('generic-automatic');
    expect(r.out).toContain('synthetic');
  });

  it('prints help and version', () => {
    expect(run('--help').out).toContain('usage: warm-prefix <command>');
    expect(run('replay', '--help').out).toContain('usage: warm-prefix replay');
    expect(run('--version').out).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
