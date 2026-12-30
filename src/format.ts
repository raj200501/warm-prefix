/**
 * Plain-text rendering helpers for the CLI. No colours, no terminal control codes.
 */
import { formatUsd, toUsd, type Pico } from './money.js';
import type { Ledger } from './types.js';

export type Cell = string | number;

/** Renders rows as a fixed-width table. Numeric columns are right-aligned, the others left-aligned. */
export function table(header: readonly string[], rows: readonly (readonly Cell[])[]): string {
  const text = rows.map((r) =>
    r.map((c) => (typeof c === 'number' ? c.toLocaleString('en-US') : c)),
  );
  const width = header.map((h, i) => Math.max(h.length, ...text.map((r) => (r[i] ?? '').length)));
  // A column is numeric when every cell that holds something is a number; empty cells (a
  // row that has no value in that column) do not decide.
  const numeric = header.map((_, i) => {
    const cells = rows.map((r) => r[i]).filter((c) => c !== undefined && c !== '');
    return (
      cells.length > 0 &&
      cells.every((c) => typeof c === 'number' || /^[-$\d.,%x]+$/.test(String(c)))
    );
  });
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

/**
 * Per-turn ledger table. A keep-alive request is a "ping" row under the turn it follows, and
 * the running total counts it. Long sessions show the first and last `limit / 2` turns.
 */
export function ledgerTable(ledger: Ledger, limit = 40): string {
  const all = ledger.turns;
  let running = 0;
  let p = 0;
  const blocks = all.map((t): Cell[][] => {
    running += t.total;
    const warm = t.cacheAfter.find((c) => c.model === t.model);
    const rows: Cell[][] = [
      [
        t.index,
        t.model + (t.switched ? ' *' : ''),
        t.promptTokens,
        t.freshTokens,
        t.cacheWriteTokens,
        t.cacheReadTokens,
        t.outputTokens,
        usd(t.total, 6),
        usd(running, 4),
        warm ? duration(warm.expiresAtMs - t.atMs) : '-',
      ],
    ];
    // Keep-alives are held in the order they were sent.
    while (p < ledger.keepAlives.length && ledger.keepAlives[p]!.afterTurn <= t.index) {
      const k = ledger.keepAlives[p++]!;
      running += k.total;
      rows.push([
        '',
        `ping ${k.model}`,
        '',
        '',
        '',
        k.cacheReadTokens,
        k.outputTokens,
        usd(k.total, 6),
        usd(running, 4),
        '',
      ]);
    }
    return rows;
  });
  const shown =
    limit > 0 && all.length > limit
      ? [
          ...blocks.slice(0, limit / 2),
          [['...', '', '', '', '', '', '', '', '', '']],
          ...blocks.slice(all.length - limit / 2),
        ]
      : blocks;
  return table(
    ['turn', 'model', 'prompt', 'fresh', 'write', 'read', 'out', 'cost', 'cumulative', 'ttl left'],
    shown.flat(),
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
  return lines.map((line) => wrap(line, '      ')).join('\n');
}

export function notes(title: string, items: readonly string[]): string {
  return items.length === 0
    ? ''
    : [`${title}:`, ...items.map((s) => wrap(`  - ${s}`, '    '))].join('\n');
}

/** The widest line of prose the commands print; tables are as wide as their columns. */
export const LINE_WIDTH = 88;

/**
 * Breaks prose at spaces so that no line is longer than `width`. Continuation lines start
 * with `indent`; a word longer than the width stays whole. Line breaks in the text are kept.
 */
export function wrap(text: string, indent = '  ', width = LINE_WIDTH): string {
  return text
    .split('\n')
    .map((whole) => {
      const lead = /^ */.exec(whole)?.[0] ?? '';
      const parts = whole.slice(lead.length).split(/( +)/);
      const lines: string[] = [];
      let line = lead + (parts[0] ?? '');
      for (let i = 1; i + 1 < parts.length; i += 2) {
        const gap = parts[i] ?? '';
        const word = parts[i + 1] ?? '';
        if (line.length + gap.length + word.length > width) {
          lines.push(line);
          line = indent + word;
        } else {
          line += gap + word;
        }
      }
      lines.push(line);
      return lines.join('\n');
    })
    .join('\n');
}
