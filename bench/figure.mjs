// Draws docs/figures/regret.svg from the committed results of experiment E2: the cost of each
// online routing policy relative to the hindsight optimum, per kind of session, on one profile.
//
//   node bench/figure.mjs            writes docs/figures/regret.svg
//   node bench/figure.mjs --print    prints the SVG instead
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const results = JSON.parse(readFileSync(new URL('bench/results/E2.json', root), 'utf8'));
const PROFILE = 'generic-explicit';
const REFERENCE = 'hindsight optimum';

const table = results.tables[0];
const column = (name) => table.header.indexOf(name);
const rows = table.rows.filter((r) => r[column('profile')] === PROFILE);
const unique = (values) => [...new Set(values)];
const kinds = unique(rows.map((r) => r[column('scenario')]));
const policies = unique(rows.map((r) => r[column('policy')])).filter((p) => p !== REFERENCE);
/** The committed ratio, as text, of one policy on one kind of session. */
const ratio = (policy, kind) =>
  rows.find((r) => r[column('policy')] === policy && r[column('scenario')] === kind)[
    column('cost / optimum')
  ];

// One mark per kind of session: a colour and a shape, so that neither carries identity alone.
const SURFACE = '#ffffff';
const INK = '#191919';
const MUTED = '#666666';
const RULE = '#e4e4e4';
const MARKS = [
  { fill: '#257de0', shape: (x, y) => `<circle cx="${x}" cy="${y}" r="6.5"` },
  { fill: '#f47230', shape: (x, y) => `<rect x="${x - 6}" y="${y - 6}" width="12" height="12"` },
  {
    fill: '#00b894',
    shape: (x, y) => `<path d="M${x} ${y - 7.5}L${x + 7.5} ${y}L${x} ${y + 7.5}L${x - 7.5} ${y}Z"`,
  },
];
const mark = (i, x, y) =>
  `${MARKS[i].shape(x, y)} fill="${MARKS[i].fill}" stroke="${SURFACE}" stroke-width="2"/>`;

const WIDTH = 820;
const TOP = 96;
const ROW = 46;
const LEFT = 190;
const RIGHT = 530;
const VALUES = [622, 735, 805];
const bottom = TOP + ROW * policies.length;
const height = bottom + 62;
const top = Math.ceil(Math.max(...policies.flatMap((p) => kinds.map((k) => Number(ratio(p, k))))));
const x = (value) => Math.round((LEFT + ((value - 1) / (top - 1)) * (RIGHT - LEFT)) * 10) / 10;
const text = (at, y, body, more = '') =>
  `<text x="${at}" y="${y}" ${more}>${String(body).replace(/&/g, '&amp;').replace(/</g, '&lt;')}</text>`;

const title = 'Cost of six routing policies relative to the hindsight optimum';
const note =
  `Simulation on synthetic sessions: profile ${PROFILE}, seed ${results.environment.seed}, ` +
  'from bench/results/E2.json.';
const out = [
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" width="${WIDTH}" height="${height}" role="img" aria-labelledby="title desc" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="13">`,
  `<title id="title">${title}</title>`,
  `<desc id="desc">${note} ${policies
    .map((p) => `${p}: ${kinds.map((k) => `${k} ${ratio(p, k)}`).join(', ')}`)
    .join('; ')}.</desc>`,
  `<rect width="${WIDTH}" height="${height}" fill="${SURFACE}"/>`,
  text(16, 28, title, `fill="${INK}" font-size="15" font-weight="600"`),
  text(16, 48, note, `fill="${MUTED}" font-size="12"`),
];
// The legend is the head of the value columns: a mark and the kind of session it stands for.
// Its labels have a set length, so that the marks keep clear of them in any font.
kinds.forEach((kind, i) => {
  const length = Math.round(6.3 * kind.length);
  out.push(
    text(
      VALUES[i],
      TOP - 14,
      kind,
      `fill="${MUTED}" font-size="12" text-anchor="end" textLength="${length}" lengthAdjust="spacingAndGlyphs"`,
    ),
    mark(i, VALUES[i] - length - 12, TOP - 18),
  );
});
for (let tick = 1; tick <= top; tick += 1) {
  out.push(
    `<line x1="${x(tick)}" y1="${TOP}" x2="${x(tick)}" y2="${bottom}" stroke="${tick === 1 ? MUTED : RULE}" stroke-width="1"/>`,
    text(x(tick), bottom + 18, `${tick}x`, `fill="${MUTED}" font-size="12" text-anchor="middle"`),
  );
}
out.push(
  text(
    LEFT,
    bottom + 40,
    'cost / hindsight optimum (1x is the optimum; lower is better)',
    `fill="${MUTED}" font-size="12"`,
  ),
);
policies.forEach((policy, row) => {
  const y = TOP + ROW * row;
  if (row > 0) {
    out.push(
      `<line x1="16" y1="${y}" x2="${WIDTH - 15}" y2="${y}" stroke="${RULE}" stroke-width="1"/>`,
    );
  }
  out.push(text(16, y + ROW / 2 + 4, policy, `fill="${INK}"`));
  kinds.forEach((kind, i) => {
    const value = ratio(policy, kind);
    out.push(mark(i, x(Number(value)), y + ROW / 2 + (i - 1) * 13));
    out.push(text(VALUES[i], y + ROW / 2 + 4, value, `fill="${INK}" text-anchor="end"`));
  });
});
out.push('</svg>', '');
const svg = out.join('\n');

if (process.argv.includes('--print')) {
  process.stdout.write(svg);
} else {
  mkdirSync(new URL('docs/figures/', root), { recursive: true });
  writeFileSync(new URL('docs/figures/regret.svg', root), svg);
  console.log(`wrote ${fileURLToPath(new URL('docs/figures/regret.svg', root))}`);
}
