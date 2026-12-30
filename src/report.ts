/**
 * Static HTML report for one session: totals, counterfactuals, cost per turn and a timeline
 * of what each model's cache held. One self-contained file: inline CSS and SVG, no scripts,
 * no external assets.
 */
import { formatUsd } from './money.js';
import type { Ledger } from './types.js';

export interface ReportRow {
  label: string;
  /** Total in picodollars. */
  total: number;
  switches: number;
  note?: string;
}

export interface ReportInput {
  title: string;
  /** The ledger the charts show (normally the session as recorded). */
  ledger: Ledger;
  /** Other schedules of the same session to compare with, e.g. the optimum and policies. */
  comparisons: ReportRow[];
  /** A second schedule drawn in full below the recorded one, normally the hindsight optimum. */
  alternative?: { label: string; ledger: Ledger };
  /** Model ids in the order of the profile, for the cache timeline. */
  models: string[];
  generatedAt?: string;
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Exact decimal rounding, the same as the command line prints. Axis values are rounded to a whole picodollar first. */
const money = (pico: number, digits = 4): string => formatUsd(Math.round(pico), digits);
const num = (n: number): string => n.toLocaleString('en-US');

function clock(ms: number): string {
  const s = Math.round(ms / 1_000);
  const h = Math.floor(s / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  return h > 0
    ? `${String(h)}h ${String(m).padStart(2, '0')}m`
    : `${String(m)}m ${String(s % 60).padStart(2, '0')}s`;
}

const COMPONENTS = [
  { key: 'inputCost', label: 'input (uncached)', color: 'var(--series-1)' },
  { key: 'cacheWriteCost', label: 'cache write', color: 'var(--series-2)' },
  { key: 'cacheReadCost', label: 'cache read', color: 'var(--series-3)' },
  { key: 'outputCost', label: 'output', color: 'var(--series-4)' },
] as const;
/** Keep-alive requests are drawn on the bar of the turn they follow, as a fifth part. */
const KEEP_ALIVE = { label: 'keep-alive pings', color: 'var(--series-5)' } as const;

/** The parts of the stacked cost chart for this ledger: four, or five when it has pings. */
function partsOf(ledger: Ledger): readonly { label: string; color: string }[] {
  return ledger.keepAlives.length > 0 ? [...COMPONENTS, KEEP_ALIVE] : COMPONENTS;
}

/** Cost of the keep-alive requests sent after each turn. */
function pingCostAfter(ledger: Ledger): number[] {
  const after = ledger.turns.map(() => 0);
  for (const k of ledger.keepAlives) after[k.afterTurn] = (after[k.afterTurn] ?? 0) + k.total;
  return after;
}

const WIDTH = 960;
const RIGHT = 16;

/** Horizontal frame shared by the charts, so their plots line up. */
interface Frame {
  left: number;
  plot: number;
}

/** Leaves room on the left for the longest model name (11 px text, about 6.4 px a character). */
function frameFor(models: readonly string[]): Frame {
  const longest = models.reduce((n, m) => Math.max(n, m.length), 0);
  const left = Math.round(Math.min(260, Math.max(64, 14 + 6.4 * longest)));
  return { left, plot: WIDTH - left - RIGHT };
}

/** Stacked cost per turn. Long sessions are drawn in buckets of several turns. */
function costChart(ledger: Ledger, frame: Frame): string {
  const { left: LEFT, plot: PLOT } = frame;
  const turns = ledger.turns;
  if (turns.length === 0) return '<p class="muted">No turns.</p>';
  const bucket = Math.ceil(turns.length / 240);
  const parts = partsOf(ledger);
  const pings = pingCostAfter(ledger);
  const groups: { from: number; to: number; parts: number[]; switched: boolean }[] = [];
  for (let i = 0; i < turns.length; i += bucket) {
    const slice = turns.slice(i, i + bucket);
    const values = COMPONENTS.map((c) =>
      slice.reduce((n, t) => n + t[c.key] + (c.key === 'outputCost' ? t.penaltyCost : 0), 0),
    );
    if (parts.length > COMPONENTS.length) {
      values.push(slice.reduce((n, t) => n + pings[t.index]!, 0));
    }
    groups.push({
      from: i,
      to: i + slice.length - 1,
      parts: values,
      switched: slice.some((t) => t.switched),
    });
  }
  const height = 220;
  const top = 12;
  const max = Math.max(...groups.map((g) => g.parts.reduce((a, b) => a + b, 0)), 1);
  const step = PLOT / groups.length;
  const barWidth = Math.max(1, Math.min(24, step - (step >= 4 ? 2 : 0)));
  const y = (v: number): number => top + height - (v / max) * height;
  const out: string[] = [];
  for (let k = 0; k <= 4; k++) {
    const v = (max * k) / 4;
    out.push(
      `<line class="grid" x1="${String(LEFT)}" x2="${String(WIDTH - RIGHT)}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>`,
      `<text class="tick" x="${String(LEFT - 8)}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${money(v, v < 1e10 ? 4 : 2)}</text>`,
    );
  }
  groups.forEach((g, i) => {
    const x = LEFT + i * step + (step - barWidth) / 2;
    let acc = 0;
    const label =
      g.from === g.to ? `turn ${String(g.from)}` : `turns ${String(g.from)}-${String(g.to)}`;
    const total = g.parts.reduce((a, b) => a + b, 0);
    const tip =
      `${label}: ${money(total, 6)}` +
      parts.map((c, j) => `\n${c.label}: ${money(g.parts[j]!, 6)}`).join('') +
      (bucket === 1 ? `\nmodel: ${turns[g.from]!.model}` : '');
    out.push(`<g><title>${esc(tip)}</title>`);
    g.parts.forEach((part, j) => {
      if (part <= 0) return;
      const y1 = y(acc + part);
      const h = y(acc) - y1;
      out.push(
        `<rect x="${x.toFixed(2)}" y="${y1.toFixed(2)}" width="${barWidth.toFixed(2)}" height="${Math.max(h, 0.5).toFixed(2)}" fill="${parts[j]!.color}" stroke="var(--surface-1)" stroke-width="${barWidth >= 4 ? '1' : '0'}"/>`,
      );
      acc += part;
    });
    // A wider invisible target so thin bars are easy to hover.
    out.push(
      `<rect x="${(LEFT + i * step).toFixed(2)}" y="${String(top)}" width="${step.toFixed(2)}" height="${String(height)}" fill="transparent"/></g>`,
    );
    if (g.switched) {
      out.push(
        `<path class="switch" d="M${(x + barWidth / 2).toFixed(2)} ${String(top + height + 3)} l-3 6 h6 z"><title>model switch in ${esc(label)}</title></path>`,
      );
    }
  });
  const ticks = Math.min(8, groups.length);
  for (let k = 0; k <= ticks; k++) {
    const i = Math.min(
      groups.length - 1,
      Math.round((k * (groups.length - 1)) / Math.max(1, ticks)),
    );
    out.push(
      `<text class="tick" x="${(LEFT + i * step + step / 2).toFixed(1)}" y="${String(top + height + 24)}" text-anchor="middle">${String(groups[i]!.from)}</text>`,
    );
  }
  out.push(
    `<text class="tick" x="${String(LEFT + PLOT / 2)}" y="${String(top + height + 42)}" text-anchor="middle">turn index${bucket > 1 ? ` (each bar sums ${String(bucket)} turns)` : ''}; triangles mark model switches</text>`,
  );
  return `<svg viewBox="0 0 ${String(WIDTH)} ${String(top + height + 50)}" role="img" aria-label="Cost per turn, stacked by component">${out.join('')}</svg>`;
}

/** One row per model: when its cache held a prefix of the current prompt, and how much of it. */
function cacheTimeline(ledger: Ledger, models: readonly string[], frame: Frame): string {
  const { left: LEFT, plot: PLOT } = frame;
  const turns = ledger.turns;
  if (turns.length === 0) return '';
  const t0 = turns[0]!.atMs;
  const last = turns[turns.length - 1]!;
  const lastExpiry = Math.max(last.atMs, ...last.cacheAfter.map((c) => c.expiresAtMs));
  const t1 = Math.max(
    last.atMs + 1,
    Math.min(lastExpiry, last.atMs + (last.atMs - t0) * 0.05 + 60_000),
  );
  const x = (ms: number): number => LEFT + ((ms - t0) / (t1 - t0)) * PLOT;
  const row = 26;
  const top = 8;
  const out: string[] = [];
  models.forEach((model, r) => {
    const y = top + r * row;
    out.push(
      `<text class="tick" x="${String(LEFT - 8)}" y="${String(y + 14)}" text-anchor="end">${esc(model)}</text>`,
      `<rect class="lane" x="${String(LEFT)}" y="${String(y + 3)}" width="${String(PLOT)}" height="14" rx="2"/>`,
    );
    // Merge consecutive turns whose warm share falls in the same band into one mark.
    let open:
      { from: number; to: number; band: number; first: number; lastTurn: number } | undefined;
    const flush = (): void => {
      if (!open) return;
      const w = Math.max(0.6, x(open.to) - x(open.from));
      out.push(
        `<rect x="${x(open.from).toFixed(2)}" y="${String(y + 3)}" width="${w.toFixed(2)}" height="14" fill="var(--series-1)" opacity="${(0.25 + 0.25 * open.band).toFixed(2)}">` +
          `<title>${esc(model)}: ${String(open.band * 25)}-${String(open.band * 25 + 25)}% of the prompt cached, turns ${String(open.first)}-${String(open.lastTurn)} (${clock(open.from - t0)} to ${clock(open.to - t0)})</title></rect>`,
      );
      open = undefined;
    };
    // What this model has cached of the current prompt changes at every turn and at every
    // keep-alive sent to it; between two such events it only runs out.
    const events = [
      ...turns.map((t, i) => {
        const c = t.cacheAfter.find((s) => s.model === model);
        return {
          at: t.atMs,
          turn: i,
          warm: c?.warmTokens ?? 0,
          expires: c?.expiresAtMs ?? t.atMs,
          prompt: t.promptTokens,
        };
      }),
      ...ledger.keepAlives
        .filter((k) => k.model === model && k.cacheReadTokens > 0)
        .map((k) => ({
          at: k.atMs,
          turn: k.afterTurn,
          warm: k.cacheReadTokens,
          expires: k.expiresAtMs,
          prompt: turns[k.afterTurn]?.promptTokens ?? 0,
        })),
    ].sort((a, b) => a.at - b.at || a.turn - b.turn);
    events.forEach((e, i) => {
      const next = i + 1 < events.length ? events[i + 1]!.at : t1;
      if (e.warm === 0 || e.prompt === 0) {
        flush();
        return;
      }
      const until = Math.min(e.expires, next);
      const band = Math.min(3, Math.floor((4 * e.warm) / e.prompt));
      if (open && open.band === band && open.to >= e.at) {
        open.to = until;
        open.lastTurn = e.turn;
      } else {
        flush();
        open = { from: e.at, to: until, band, first: e.turn, lastTurn: e.turn };
      }
      if (until < next) flush();
    });
    flush();
    for (const k of ledger.keepAlives) {
      if (k.model !== model || k.atMs > t1) continue;
      out.push(
        `<circle class="ping" cx="${x(k.atMs).toFixed(2)}" cy="${String(y + 20.5)}" r="2">` +
          `<title>keep-alive to ${esc(model)} at ${clock(k.atMs - t0)}: ${k.cacheReadTokens > 0 ? `read ${num(k.cacheReadTokens)} tokens, ${money(k.total, 6)}` : 'nothing alive, not sent'}</title></circle>`,
      );
    }
    if (turns.length <= 600) {
      turns.forEach((t) => {
        if (t.model === model) {
          out.push(
            `<line class="mark" x1="${x(t.atMs).toFixed(2)}" x2="${x(t.atMs).toFixed(2)}" y1="${String(y + 18)}" y2="${String(y + 23)}"/>`,
          );
        }
      });
    }
  });
  const base = top + models.length * row + 4;
  for (let k = 0; k <= 6; k++) {
    const ms = t0 + ((t1 - t0) * k) / 6;
    out.push(
      `<text class="tick" x="${x(ms).toFixed(1)}" y="${String(base + 12)}" text-anchor="${k === 0 ? 'start' : k === 6 ? 'end' : 'middle'}">${clock(ms - t0)}</text>`,
    );
  }
  out.push(
    `<text class="tick" x="${String(LEFT + PLOT / 2)}" y="${String(base + 30)}" text-anchor="middle">time since the first request; darker means more of the prompt is cached; ticks below a lane are turns run on that model${ledger.keepAlives.length > 0 ? ', circles are keep-alive pings' : ''}</text>`,
  );
  return `<svg viewBox="0 0 ${String(WIDTH)} ${String(base + 38)}" role="img" aria-label="Cache state per model over time">${out.join('')}</svg>`;
}

function turnTable(ledger: Ledger): string {
  const limit = 400;
  const turns = ledger.turns;
  const shown =
    turns.length > limit
      ? [...turns.slice(0, limit / 2), undefined, ...turns.slice(turns.length - limit / 2)]
      : turns;
  const rows = shown.map((t) => {
    if (!t)
      return `<tr><td colspan="9" class="muted">... ${String(turns.length - limit)} turns not shown ...</td></tr>`;
    const warm = t.cacheAfter.find((c) => c.model === t.model);
    return (
      `<tr><td>${String(t.index)}</td><td class="l">${esc(t.model)}${t.switched ? ' (switch)' : ''}</td>` +
      `<td>${num(t.promptTokens)}</td><td>${num(t.freshTokens)}</td><td>${num(t.cacheWriteTokens)}</td>` +
      `<td>${num(t.cacheReadTokens)}</td><td>${num(t.outputTokens)}</td><td>${money(t.total, 6)}</td>` +
      `<td>${warm ? clock(Math.max(0, warm.expiresAtMs - t.atMs)) : '-'}</td></tr>` +
      ledger.keepAlives
        .filter((k) => k.afterTurn === t.index)
        .map(
          (k) =>
            `<tr class="muted"><td></td><td class="l">ping ${esc(k.model)}</td><td></td><td></td><td></td>` +
            `<td>${num(k.cacheReadTokens)}</td><td>${num(k.outputTokens)}</td><td>${money(k.total, 6)}</td>` +
            `<td>${clock(Math.max(0, k.expiresAtMs - k.atMs))}</td></tr>`,
        )
        .join('')
    );
  });
  return (
    '<table><thead><tr><th>turn</th><th class="l">model</th><th>prompt</th><th>uncached</th><th>cache write</th>' +
    '<th>cache read</th><th>output</th><th>cost</th><th>lifetime left</th></tr></thead><tbody>' +
    rows.join('') +
    '</tbody></table>'
  );
}

const STYLE = `
:root{color-scheme:light dark}
.viz-root{--surface-1:#ffffff;--surface-2:#f4f4f4;--text-primary:#191919;--text-secondary:#666666;--rule:#dddddd;
--series-1:#257de0;--series-2:#f47230;--series-3:#00b894;--series-4:#f2a600;--series-5:#ee7fac}
@media (prefers-color-scheme:dark){.viz-root{--surface-1:#191919;--surface-2:#262626;--text-primary:#efefef;--text-secondary:#9c9c9c;--rule:#3a3a3a;
--series-1:#338ced;--series-2:#e76624;--series-3:#00a888;--series-4:#d28e05;--series-5:#e24d8b}}
body{margin:0;background:var(--surface-1)}
.viz-root{background:var(--surface-1);color:var(--text-primary);font:14px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:1000px;margin:0 auto;padding:24px 20px 48px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 8px}
.muted,.tick{color:var(--text-secondary);fill:var(--text-secondary)}
.tick{font-size:11px}
.tiles{display:flex;flex-wrap:wrap;gap:12px;margin:16px 0}
.tile{background:var(--surface-2);border-radius:8px;padding:10px 14px;min-width:150px}
.tile b{display:block;font-size:20px;font-weight:600}
.tile span{color:var(--text-secondary);font-size:12px}
svg{width:100%;height:auto;display:block}
.grid{stroke:var(--rule);stroke-width:1}
.lane{fill:var(--surface-2)}
.mark{stroke:var(--text-secondary);stroke-width:1}
.ping{fill:var(--surface-1);stroke:var(--series-5);stroke-width:1.5}
.switch{fill:var(--text-secondary)}
.legend{display:flex;flex-wrap:wrap;gap:16px;font-size:12px;color:var(--text-secondary);margin:4px 0 8px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
table{border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums}
th,td{padding:3px 8px;text-align:right;border-bottom:1px solid var(--rule)}
th{color:var(--text-secondary);font-weight:500;position:sticky;top:0;background:var(--surface-1)}
.l{text-align:left}
details{margin-top:8px}summary{cursor:pointer;color:var(--text-secondary)}
ul{padding-left:20px}li{margin:2px 0}
`;

/** Cost chart, cache timeline and turn table of one schedule. */
function charts(ledger: Ledger, label: string, models: readonly string[], frame: Frame): string[] {
  const t = ledger.totals;
  return [
    `<h2>Cost per turn, ${esc(label)}</h2>`,
    `<div class="legend">${partsOf(ledger)
      .map((c) => `<span><i style="background:${c.color}"></i>${c.label}</span>`)
      .join('')}</div>`,
    costChart(ledger, frame),
    `<div class="muted">Totals: ${COMPONENTS.map((c, i) => `${c.label} ${money([t.input, t.cacheWrite, t.cacheRead, t.output][i]!)}`).join(', ')}` +
      (t.penalty > 0 ? `, retry surcharge ${money(t.penalty)} (drawn with output)` : '') +
      (ledger.keepAlives.length > 0
        ? `, ${String(ledger.keepAlives.length)} keep-alive pings ${money(t.keepAlive)} (drawn on the turn they follow)`
        : '') +
      '.</div>',
    `<h2>Cache state per model, ${esc(label)}</h2>`,
    cacheTimeline(ledger, models, frame),
    `<details${ledger.turns.length <= 60 ? ' open' : ''}><summary>per-turn ledger, ${esc(label)} (${String(ledger.turns.length)} turns)</summary>${turnTable(ledger)}</details>`,
  ];
}

/** Renders the report as one HTML document. */
export function renderReport(input: ReportInput): string {
  const { ledger } = input;
  const frame = frameFor(input.models);
  const t = ledger.totals;
  const first = ledger.turns[0];
  const last = ledger.turns[ledger.turns.length - 1];
  const span = first && last ? last.atMs - first.atMs : 0;
  const read = ledger.turns.reduce((n, x) => n + x.cacheReadTokens, 0);
  const prompt = ledger.turns.reduce((n, x) => n + x.promptTokens, 0);
  const tiles = [
    [money(t.total), 'total as recorded'],
    [String(ledger.turns.length), 'turns'],
    [String(ledger.switches), 'model switches'],
    [
      prompt > 0 ? `${((100 * read) / prompt).toFixed(1)}%` : '-',
      'of prompt tokens read from cache',
    ],
    [clock(span), 'first to last request'],
  ];
  const base = t.total;
  const comparisons = [
    { label: 'as recorded', total: base, switches: ledger.switches } satisfies ReportRow,
    ...input.comparisons,
  ];
  const parts: string[] = [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${esc(input.title)}</title><style>${STYLE}</style></head><body><main class="viz-root">`,
    `<h1>${esc(input.title)}</h1>`,
    `<div class="muted">session ${esc(ledger.session)} &middot; profile ${esc(ledger.profile)} as of ${esc(ledger.profileAsOf)}` +
      (input.generatedAt ? ` &middot; generated ${esc(input.generatedAt)}` : '') +
      '</div>',
    `<div class="tiles">${tiles.map(([v, k]) => `<div class="tile"><b>${esc(v!)}</b><span>${esc(k!)}</span></div>`).join('')}</div>`,
    '<h2>What other schedules would have cost</h2>',
    '<table><thead><tr><th class="l">schedule</th><th>total</th><th>relative to recorded</th><th>switches</th><th class="l">note</th></tr></thead><tbody>',
    ...comparisons.map(
      (c) =>
        `<tr><td class="l">${esc(c.label)}</td><td>${money(c.total, 6)}</td><td>${base > 0 ? (c.total / base).toFixed(3) : '-'}</td><td>${String(c.switches)}</td><td class="l muted">${esc(c.note ?? '')}</td></tr>`,
    ),
    '</tbody></table>',
    ...charts(ledger, 'as recorded', input.models, frame),
    ...(input.alternative
      ? charts(input.alternative.ledger, input.alternative.label, input.models, frame)
      : []),
    '<h2>Assumptions</h2>',
    `<ul>${ledger.assumptions.map((a) => `<li>${esc(a)}</li>`).join('')}</ul>`,
  ];
  if (ledger.warnings.length > 0) {
    parts.push(
      '<h2>Warnings</h2>',
      `<ul>${ledger.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`,
    );
  }
  parts.push('</main></body></html>\n');
  return parts.join('\n');
}
