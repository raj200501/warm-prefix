/**
 * The commands beyond replay and reconcile, driven in-process through `main`.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { parseDuration, parseGapModel, runs } from '../src/cli-analysis.js';
import { loadProfile, optimalSchedule, parseTrace, replay } from '../src/index.js';
import type { Regret } from '../src/index.js';

/** Output with every run of white space as one blank, so a wrapped line reads as one. */
const unwrapped = (text: string): string => text.replace(/\s+/g, ' ');

const examples = new URL('../examples/traces/', import.meta.url).pathname;
const detour = `${examples}detour.jsonl`;

function run(...argv: string[]): { code: number; out: string; err: string } {
  const out: string[] = [];
  const err: string[] = [];
  const code = main(argv, { out: (t) => out.push(t), err: (t) => err.push(t) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

let dir = '';
let trace = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'warm-prefix-cli-'));
  trace = join(dir, 'interactive.jsonl');
  expect(
    run('synth', '--scenario', 'interactive', '--seed', '5', '--sessions', '2', '--out', trace)
      .code,
  ).toBe(0);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('cli: synth', () => {
  it('prints the same trace for the same seed and writes it to a file on request', () => {
    const a = run('synth', '--scenario', 'interactive', '--seed', '5', '--sessions', '2');
    expect(a.code).toBe(0);
    expect(a.out + '\n').toBe(readFileSync(trace, 'utf8'));
    expect(run('synth', '--seed', '6').out).not.toBe(run('synth', '--seed', '5').out);
    const sessions = parseTrace(a.out);
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.meta?.['synthetic'] === true)).toBe(true);
  });

  it('rejects unknown scenarios and bad counts', () => {
    const bad = run('synth', '--scenario', 'nope');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('interactive, implementation, mission');
    expect(run('synth', '--sessions', '0').code).toBe(2);
    expect(run('synth', '--seed', '1.5').code).toBe(2);
  });
});

describe('cli: optimal', () => {
  it('prints the schedule and what it saves', () => {
    const r = run('optimal', detour);
    expect(r.code).toBe(0);
    expect(r.out).toContain('as recorded        $0.132887  (3 switches)');
    expect(r.out).toContain(
      'hindsight optimum  $0.005644  (0 switches)  95.8% below the recorded cost',
    );
    expect(r.out).toContain('schedule: 0-7 syn-small');
    expect(r.out).toContain('The optimum knows the whole session in advance');
  });

  it('restricts the models and agrees with the library', () => {
    const r = run('optimal', trace, '--models', 'syn-large,syn-medium', '--json');
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out) as {
      optimalTotal: number;
      recordedTotal: number;
      assignment: string[];
    };
    const session = parseTrace(readFileSync(trace, 'utf8'))[0]!;
    const profile = loadProfile('generic-explicit');
    expect(parsed.recordedTotal).toBe(replay(session, profile).totals.total);
    expect(parsed.optimalTotal).toBe(
      optimalSchedule(session, profile, { models: ['syn-large', 'syn-medium'] }).total,
    );
    expect(new Set(parsed.assignment).has('syn-small')).toBe(false);
    expect(parsed.optimalTotal).toBeLessThanOrEqual(parsed.recordedTotal);
    const all = JSON.parse(run('optimal', trace, '--json').out) as { optimalTotal: number };
    expect(all.optimalTotal).toBeLessThanOrEqual(parsed.optimalTotal);
  });

  it('prints the ledger of the optimal schedule with --all and picks sessions by id', () => {
    const r = run('optimal', trace, '--session', 'interactive-5-1', '--all');
    expect(r.code).toBe(0);
    expect(r.out).toContain('session interactive-5-1:');
    expect(r.out).toMatch(/turn\s+model/);
    expect(run('optimal', trace, '--models', 'syn-small').code).toBe(1);
  });

  it('re-prices under counterfactual assumptions', () => {
    const base = JSON.parse(run('optimal', trace, '--json').out) as { optimalTotal: number };
    const dearer = JSON.parse(
      run(
        'optimal',
        trace,
        '--json',
        '--output-multiplier',
        'syn-small=3',
        '--output-multiplier',
        'syn-medium=2',
      ).out,
    ) as { optimalTotal: number };
    expect(dearer.optimalTotal).toBeGreaterThan(base.optimalTotal);
    const soft = JSON.parse(
      run('optimal', trace, '--json', '--tier-policy', 'penalty', '--retry-penalty', '500').out,
    ) as { optimalTotal: number };
    expect(soft.optimalTotal).toBeLessThanOrEqual(base.optimalTotal);
    expect(run('optimal', trace, '--output-multiplier', 'nope').code).toBe(2);
    expect(run('optimal', trace, '--tier-policy', 'nope').code).toBe(2);
    const bad = run('optimal', trace, '--tier-policy', 'penalty', '--retry-penalty', '0.5');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('whole number of thousandths');
  });
});

describe('cli: regret', () => {
  it('lists every policy with its cost relative to the optimum', () => {
    const r = run('regret', trace);
    expect(r.code).toBe(0);
    for (const name of [
      'always-frontier',
      'cache-blind',
      'compaction-only',
      'break-even ',
      'break-even-survival',
      'break-even-bayes',
    ]) {
      expect(r.out).toContain(name);
    }
    expect(r.out).toContain('in-sample; pass --corpus for a held-out fit');
    expect(r.out).toContain('break-even-bayes: prior of 1 run of 8 turns');
    const rows = JSON.parse(run('regret', trace, '--json').out) as Regret[];
    expect(rows).toHaveLength(6);
    for (const row of rows) {
      expect(row.cost).toBeGreaterThanOrEqual(row.optimal);
      expect(row.regret).toBe(row.cost - row.optimal);
      expect(row.ratio).toBeCloseTo(row.cost / row.optimal, 12);
    }
  });

  it('selects policies, takes a corpus and rejects unknown names', () => {
    const r = run(
      'regret',
      trace,
      '--policy',
      'cache-blind',
      '--policy',
      'break-even-survival',
      '--corpus',
      trace,
      '--json',
    );
    expect((JSON.parse(r.out) as Regret[]).map((x) => x.policy)).toEqual([
      'cache-blind',
      'break-even-survival',
    ]);
    const text = run(
      'regret',
      trace,
      '--policy',
      'break-even',
      '--horizon',
      '3',
      '--hysteresis',
      '0.5',
    );
    expect(text.out).toContain('horizon 3 turns, hysteresis 0.5');
    const bad = run('regret', trace, '--policy', 'nope');
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('unknown policy "nope"');
  });
});

describe('cli: breakeven', () => {
  it('answers the three questions and agrees with the numeric search', () => {
    const cases = [
      [
        'switch',
        '--from',
        'syn-large',
        '--to',
        'syn-medium',
        '--prompt',
        '60000',
        '--growth',
        '1500',
        '--output',
        '400',
        '--candidate-warm',
        '0',
      ],
      [
        'switch',
        '--from',
        'syn-medium',
        '--to',
        'syn-large',
        '--prompt',
        '60000',
        '--growth',
        '1500',
      ],
      [
        'compaction',
        '--model',
        'syn-large',
        '--prompt',
        '120000',
        '--stable',
        '3000',
        '--summary',
        '4000',
      ],
      [
        'fork-spec',
        '--parent',
        'syn-large',
        '--child',
        'syn-small',
        '--parent-prompt',
        '90000',
        '--spec',
        '2500',
        '--child-system',
        '3000',
        '--growth',
        '1500',
        '--output',
        '300',
      ],
    ];
    for (const c of cases) {
      const closed = JSON.parse(run('breakeven', ...c, '--json').out) as {
        turns: number | null;
        method: string;
      };
      const numeric = JSON.parse(run('breakeven', ...c, '--json', '--numeric').out) as {
        turns: number | null;
        method: string;
      };
      expect(closed.method).toBe('closed-form');
      expect(numeric.method).toBe('numeric');
      expect(numeric.turns).toBe(closed.turns);
    }
  });

  it('prints the worked compaction example', () => {
    const r = run(
      'breakeven',
      'compaction',
      '--model',
      'syn-large',
      '--prompt',
      '120000',
      '--stable',
      '3000',
      '--summary',
      '4000',
    );
    expect(r.code).toBe(0);
    expect(unwrapped(r.out)).toContain(
      'compacting 117000 tokens of history to 4000 on syn-large: pays from turn 4',
    );
    expect(r.out).toContain('one-time cost $0.128375, then $0.056500 saved per turn');
    const sw = run(
      'breakeven',
      'switch',
      '--from',
      'syn-medium',
      '--to',
      'syn-large',
      '--prompt',
      '60000',
    );
    expect(sw.out).toContain('never cheaper (closed-form)');
    const flat = run(
      'breakeven',
      'compaction',
      '--model',
      'syn-large',
      '--prompt',
      '120000',
      '--stable',
      '3000',
      '--summary',
      '117000',
    );
    expect(unwrapped(flat.out)).toContain(
      'compacting 117000 tokens of history to 117000 on syn-large: never pays after the compaction',
    );
  });

  it('names the cheaper side as the break-even does, also past the exact money range', () => {
    // A price sheet with a twin of syn-large that is one picodollar per output token cheaper:
    // the break-even lies more than a billion turns out, where each side has cost over
    // $70 million and the two costs print as the same number.
    const sheet = JSON.parse(
      readFileSync(new URL('../profiles/generic-explicit.json', import.meta.url), 'utf8'),
    ) as { id: string; models: { id: string; output: number }[] };
    const large = sheet.models.find((m) => m.id === 'syn-large')!;
    sheet.id = 'near-twins';
    sheet.models.push({ ...large, id: 'syn-large-twin', output: large.output - 1 });
    const twins = join(dir, 'near-twins.json');
    writeFileSync(twins, JSON.stringify(sheet));
    const cheaperAt = (out: string, turns: number): string | undefined =>
      out
        .split('\n')
        .find((line) => line.trimStart().startsWith(`${turns.toLocaleString('en-US')} `))
        ?.trim()
        .split(/\s{2,}/)
        .at(-1);
    const breakEvenOf = (out: string): number => Number(/from turn (\d+)/.exec(out)?.[1]);

    const sw = run(
      'breakeven',
      'switch',
      '--profile',
      twins,
      '--from',
      'syn-large',
      '--to',
      'syn-large-twin',
      '--prompt',
      '100000',
      '--output',
      '500',
    );
    expect(sw.code).toBe(0);
    expect(breakEvenOf(sw.out)).toBe(1_150_000_001);
    expect(cheaperAt(sw.out, 1_150_000_000)).toBe('syn-large');
    expect(cheaperAt(sw.out, 1_150_000_001)).toBe('syn-large-twin');

    const fork = run(
      'breakeven',
      'fork-spec',
      '--profile',
      twins,
      '--parent',
      'syn-large',
      '--child',
      'syn-large-twin',
      '--parent-prompt',
      '99700',
      '--task',
      '300',
      '--spec',
      '2000',
      '--child-system',
      '98000',
      '--output',
      '500',
    );
    expect(fork.code).toBe(0);
    const turns = breakEvenOf(fork.out);
    expect(turns).toBeGreaterThan(1_000_000_000);
    expect(cheaperAt(fork.out, turns - 1)).toBe('fork');
    expect(cheaperAt(fork.out, turns)).toBe('brief');
  });

  it('asks for the kind and the required options', () => {
    expect(run('breakeven').code).toBe(2);
    expect(run('breakeven', 'nope').code).toBe(2);
    const missing = run('breakeven', 'switch', '--from', 'syn-large', '--prompt', '100');
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('--to is required');
    expect(
      run('breakeven', 'switch', '--from', 'syn-large', '--to', 'nope', '--prompt', '100').code,
    ).toBe(1);
  });
});

describe('cli: keepalive', () => {
  it('plans for an unknown gap with the rent-or-buy rule', () => {
    const r = run('keepalive', '--model', 'syn-large', '--warm', '100000');
    expect(r.code).toBe(0);
    expect(r.out).toContain(
      'one ping costs $0.050025, one miss costs $0.575000; pings go out every 295 s',
    );
    expect(r.out).toContain('plan (rent-or-buy): ping at most 10 time(s)');
    expect(r.out).toContain('cost <= 1.954 x hindsight optimum for any gap');
  });

  it('plans exactly for a known gap and compares lifetime classes', () => {
    const r = run('keepalive', '--model', 'syn-large', '--warm', '100000', '--gap', '20m');
    expect(r.out).toContain('plan (offline): ping at most 4 time(s)');
    expect(r.out).toContain('cost $0.200100');
    expect(r.out).toContain('5m *');
    const long = run('keepalive', '--model', 'syn-large', '--warm', '100000', '--gap', '3h');
    expect(long.out).toContain('do not ping; let the entry expire');
  });

  it('uses a gap distribution when one is given', () => {
    const r = run(
      'keepalive',
      '--model',
      'syn-large',
      '--warm',
      '100000',
      '--gap-model',
      'lognormal:median=4m,sigma=1.2',
      '--write-tokens',
      '2000',
      '--json',
    );
    const parsed = JSON.parse(r.out) as {
      plan: { rule: string; pings: number; expectedCost: number };
      lifetimeChoice: { lifetime: string };
    };
    expect(parsed.plan.rule).toBe('bayes');
    expect(parsed.plan.pings).toBe(29);
    expect(parsed.lifetimeChoice.lifetime).toBe('1h');
  });

  it('rejects malformed input', () => {
    expect(run('keepalive', '--warm', '1000').code).toBe(2);
    expect(run('keepalive', '--model', 'syn-large').code).toBe(2);
    expect(run('keepalive', '--model', 'syn-large', '--warm', '1000', '--gap', 'soon').code).toBe(
      2,
    );
    expect(
      run('keepalive', '--model', 'syn-large', '--warm', '1000', '--gap-model', 'weibull:k=2').code,
    ).toBe(2);
    expect(
      run('keepalive', '--model', 'syn-large', '--warm', '1000', '--gap-model', 'exponential').code,
    ).toBe(2);
    expect(
      run('keepalive', '--model', 'syn-large', '--warm', '1000', '--lifetime', '7d').code,
    ).toBe(1);
  });
});

describe('cli: report', () => {
  it('writes one self-contained HTML file', () => {
    const out = join(dir, 'report.html');
    const r = run('report', trace, '--out', out, '--title', 'A <b> & c');
    expect(r.code).toBe(0);
    expect(r.out).toContain(`wrote ${out}`);
    const html = readFileSync(out, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('<title>A &lt;b&gt; &amp; c</title>');
    expect(html).toContain('interactive-5-0');
    expect(html).toContain('hindsight optimum');
    expect(html).toContain('aria-label="Cost per turn, stacked by component"');
    expect(html).toContain('aria-label="Cache state per model over time"');
    // No scripts, no external assets.
    expect(html).not.toMatch(/<script|<link|<img|<iframe|@import|url\(|https?:\/\//i);
    // A session without keep-alives has no fifth part in the legend and no ping marks.
    expect(html).not.toContain('keep-alive pings');
    expect(html).not.toContain('<circle class="ping"');
  });

  it('draws recorded keep-alive requests: cost part, timeline marks and ledger rows', () => {
    const out = join(dir, 'report-pings.html');
    expect(run('report', `${examples}harness.jsonl`, '--out', out).code).toBe(0);
    const html = readFileSync(out, 'utf8');
    expect(html).toContain(
      '<span><i style="background:var(--series-5)"></i>keep-alive pings</span>',
    );
    expect(html).toContain('16 keep-alive pings $0.5214 (drawn on the turn they follow)');
    expect(html.match(/<circle class="ping"/g)).toHaveLength(16);
    expect(html.match(/<td class="l">ping syn-(large|medium)<\/td>/g)).toHaveLength(16);
    expect(html).toContain('circles are keep-alive pings');
    expect(html).toContain('knowing the whole session, without keep-alive pings');
    // The first ping to the large model: sent 5m47s in, 37,420 tokens read.
    expect(html).toContain(
      '<title>keep-alive to syn-large at 5m 47s: read 37,420 tokens, $0.018735</title>',
    );
    expect(html).not.toMatch(/<script|<link|<img|<iframe|@import|url\(|https?:\/\//i);
  });
});

describe('cli: bench', () => {
  it('runs selected experiments in smoke mode and writes their results', () => {
    const out = join(dir, 'bench');
    const r = run('bench', '--smoke', '--only', 'e3,E4', '--out', out);
    expect(r.code).toBe(0);
    expect(r.out).toContain('E3. Keep-alive');
    expect(existsSync(join(out, 'E3.md'))).toBe(true);
    expect(existsSync(join(out, 'E4.json'))).toBe(true);
    expect(existsSync(join(out, 'E1.md'))).toBe(false);
    const md = readFileSync(join(out, 'E3.md'), 'utf8');
    expect(md).toContain('npx warm-prefix bench --only E3 --smoke');
    expect(md).toContain('Simulation on synthetic sessions');
    expect(readFileSync(join(out, 'README.md'), 'utf8')).toContain('[E4](E4.md)');
    expect(run('bench', '--only', 'E9').code).toBe(2);
  });

  it('keeps the other experiments in the index when one is regenerated', () => {
    const out = join(dir, 'bench-index');
    const first = run('bench', '--smoke', '--only', 'E3,E4', '--out', out);
    expect(first.out).toContain(`wrote 5 files to ${out}`); // two experiments, md and json, and the index
    const again = run('bench', '--smoke', '--only', 'E4', '--seed', '2', '--out', out);
    expect(again.code).toBe(0);
    expect(again.out).toContain(`wrote 3 files to ${out}`);
    const index = readFileSync(join(out, 'README.md'), 'utf8');
    expect(index).toContain('[E3](E3.md)');
    expect(index).toContain('[E4](E4.md)');
    // The two files now come from different runs, and the index says which.
    expect(index).toMatch(/\| \[E3\]\(E3\.md\) \|.*seed 1, smoke run/);
    expect(index).toMatch(/\| \[E4\]\(E4\.md\) \|.*seed 2, smoke run/);
    // A file that is not a result is left alone and not listed.
    expect(index).not.toContain('E9');
  });
});

describe('cli helpers', () => {
  it('formats a schedule as runs', () => {
    expect(runs([])).toBe('');
    expect(runs(['a'])).toBe('0 a');
    expect(runs(['a', 'a', 'b', 'a', 'a', 'a'])).toBe('0-1 a, 2 b, 3-5 a');
  });

  it('parses durations', () => {
    expect(parseDuration('1500', 'x')).toBe(1_500);
    expect(parseDuration('1500ms', 'x')).toBe(1_500);
    expect(parseDuration('90s', 'x')).toBe(90_000);
    expect(parseDuration('2.5m', 'x')).toBe(150_000);
    expect(parseDuration('1h', 'x')).toBe(3_600_000);
    expect(() => parseDuration('1 day', 'x')).toThrow(/must be a duration/);
    expect(() => parseDuration('-5s', 'x')).toThrow();
  });

  it('parses gap models', () => {
    expect(parseGapModel('unknown')).toEqual({ kind: 'unknown' });
    expect(parseGapModel('fixed:gap=90s')).toEqual({ kind: 'fixed', gapMs: 90_000 });
    expect(parseGapModel('exponential:mean=4m')).toEqual({ kind: 'exponential', meanMs: 240_000 });
    expect(parseGapModel('lognormal:median=6m,sigma=1.2')).toEqual({
      kind: 'lognormal',
      medianMs: 360_000,
      sigma: 1.2,
    });
    expect(parseGapModel('pareto:min=30s,alpha=1.1')).toEqual({
      kind: 'pareto',
      minMs: 30_000,
      alpha: 1.1,
    });
    expect(() => parseGapModel('pareto:min=30s')).toThrow(/needs alpha/);
    expect(() => parseGapModel('lognormal:median=6m,sigma=0')).toThrow(/positive/);
    expect(() => parseGapModel('exponential:mean')).toThrow(/name=value/);
  });
});
