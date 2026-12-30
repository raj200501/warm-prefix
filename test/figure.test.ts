/**
 * The results figure of the README is what `npm run figure` draws from the committed results.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(new URL('..', import.meta.url).pathname);

describe('docs/figures/regret.svg', () => {
  const drawn = spawnSync(process.execPath, [join(root, 'bench', 'figure.mjs'), '--print'], {
    encoding: 'utf8',
  });
  const committed = readFileSync(join(root, 'docs', 'figures', 'regret.svg'), 'utf8');

  it('is what bench/figure.mjs draws from bench/results/E2.json', () => {
    expect(drawn.stderr).toBe('');
    expect(drawn.status).toBe(0);
    expect(committed).toBe(drawn.stdout);
  });

  it('prints every ratio of the profile it shows and says that the sessions are synthetic', () => {
    const e2 = JSON.parse(readFileSync(join(root, 'bench', 'results', 'E2.json'), 'utf8')) as {
      tables: { header: string[]; rows: string[][] }[];
    };
    const table = e2.tables[0]!;
    const at = (name: string): number => table.header.indexOf(name);
    const rows = table.rows.filter(
      (r) => r[at('profile')] === 'generic-explicit' && r[at('policy')] !== 'hindsight optimum',
    );
    expect(rows).toHaveLength(18);
    for (const r of rows) expect(committed).toContain(`>${r[at('cost / optimum')]!}</text>`);
    expect(committed).toContain('Simulation on synthetic sessions');
  });
});

describe('docs/PAPER.md', () => {
  it('states no number that is not in the committed results or the harness output', () => {
    const paper = readFileSync(join(root, 'docs', 'PAPER.md'), 'utf8').split('## References')[0]!;
    const results = readdirSync(join(root, 'bench', 'results'))
      .map((name) => readFileSync(join(root, 'bench', 'results', name), 'utf8'))
      .join('\n');
    const harness = spawnSync(process.execPath, [join(root, 'examples', 'harness.mjs')], {
      encoding: 'utf8',
    }).stdout;
    const numbers = [...new Set(paper.match(/\$?\d+\.\d+%?|\b\d{4,}\b/g) ?? [])];
    expect(numbers.length).toBeGreaterThan(30);
    expect(numbers.filter((n) => !results.includes(n) && !harness.includes(n))).toEqual([]);
  });

  it('has the committed ratios of E2 in its table', () => {
    const paper = readFileSync(join(root, 'docs', 'PAPER.md'), 'utf8');
    const e2 = JSON.parse(readFileSync(join(root, 'bench', 'results', 'E2.json'), 'utf8')) as {
      tables: { header: string[]; rows: string[][] }[];
    };
    const table = e2.tables[0]!;
    const at = (name: string): number => table.header.indexOf(name);
    const ratio = (policy: string, kind: string): string =>
      table.rows.find(
        (r) =>
          r[at('profile')] === 'generic-explicit' &&
          r[at('policy')] === policy &&
          r[at('scenario')] === kind,
      )?.[at('cost / optimum')] ?? 'missing';
    const policies = [
      'always-frontier',
      'cache-blind',
      'compaction-only',
      'break-even',
      'break-even-survival',
      'break-even-bayes',
    ];
    for (const policy of policies) {
      const cells = ['interactive', 'implementation', 'mission'].map((k) => ratio(policy, k));
      const row = new RegExp(`\\| ${policy} +\\| ${cells.join(' +\\| ')} +\\|`);
      expect(paper).toMatch(row);
    }
  });
});
