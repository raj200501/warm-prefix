/**
 * Plain-text rendering helpers for the CLI. No colours, no terminal control codes.
 */
import { formatUsd, toUsd, type Pico } from './money.js';
import type { Ledger } from './types.js';

export type Cell = string | number;

/** Renders rows as a fixed-width table. Numbers are right-aligned, strings left-aligned. */
export function table(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const text = rows.map((r) =>
    r.map((c) => (typeof c === 'number' ? c.toLocaleString('en-US') : c)),
  );
  const width = header.map((h, i) => Math.max(h.length, ...text.map((r) => (r[i] ?? '').length)));
  const numeric = header.map(
    (_, i) =>
      rows.length > 0 &&
      rows.every((r) => typeof r[i] === 'number' || /^[-$\d.,%x]+$/.test(String(r[i]))),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((c, i) => (numeric[i] ? c.padStart(width[i]!) : c.padEnd(width[i]!)))
      .join('  ')
      .trimEnd();
  return [line(header), line(width.map((w) => '-'.repeat(w))), ...text.map(line)].join('\n');
}

export function usd(pico: Pico, digits = 4): string {
  return formatUsd(pico, digits);
}

export function percent(x: number, digits = 1): string {
  return `${(x * 100).toFixed(digits)}%`;
}

export function ratio(a: Pico, b: Pico, digits = 3): string {
  return b === 0 ? 'n/a' : (toUsd(a) / toUsd(b)).toFixed(digits);
}

export function duration(ms: number): string {
  if (ms < 1_000) return `${String(Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(2)}h`;
}

/** Per-turn ledger table. Long sessions show the first and last `limit / 2` turns. */
export function ledgerTable(ledger: Ledger, limit = 40): string {
  const all = ledger.turns;
  const shown =
    limit > 0 && all.length > limit
      ? [...all.slice(0, limit / 2), undefined, ...all.slice(all.length - limit / 2)]
      : all;
  let running = 0;
  const cumulative = all.map((t) => (running += t.total));
  const rows = shown.map((t): Cell[] => {
    if (!t) return ['...', '', '', '', '', '', '', '', '', ''];
    const warm = t.cacheAfter.find((c) => c.model === t.model);
    return [
      t.index,
      t.model + (t.switched ? ' *' : ''),
      t.promptTokens,
      t.freshTokens,
      t.cacheWriteTokens,
      t.cacheReadTokens,
      t.outputTokens,
      usd(t.total, 6),
      usd(cumulative[t.index]!, 4),
      warm ? duration(warm.expiresAtMs - t.atMs) : '-',
    ];
  });
  return table(
    ['turn', 'model', 'prompt', 'fresh', 'write', 'read', 'out', 'cost', 'cumulative', 'ttl left'],
    rows,
  );
}

export function ledgerSummary(ledger: Ledger): string {
  const t = ledger.totals;
  const lines = [
    `session ${ledger.session}: ${String(ledger.turns.length)} turns, ${String(ledger.switches)} model switches`,
    `profile ${ledger.profile} (as of ${ledger.profileAsOf})`,
    `total ${usd(t.total, 6)}  =  input ${usd(t.input)} + cache write ${usd(t.cacheWrite)} + cache read ${usd(t.cacheRead)} + output ${usd(t.output)}` +
      (t.penalty > 0 ? ` + retry surcharge ${usd(t.penalty)}` : '') +
      (ledger.keepAlives.length > 0
        ? ` + keep-alive ${usd(t.keepAlive)} (${String(ledger.keepAlives.length)} pings)`
        : ''),
  ];
  return lines.join('\n');
}

export function notes(title: string, items: readonly string[]): string {
  return items.length === 0 ? '' : [`${title}:`, ...items.map((s) => `  - ${s}`)].join('\n');
}
