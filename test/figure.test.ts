/**
 * The results figure of the README is what `npm run figure` draws from the committed results.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
