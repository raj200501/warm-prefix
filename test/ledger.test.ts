import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { loadProfile, replay, reprice, validateSession, TRACE_SCHEMA } from '../src/index.js';
import type { Profile, Session, Turn } from '../src/index.js';
import { arbInstance } from './arbitraries.js';
import { referenceReplay } from './reference.js';

const explicit = loadProfile('generic-explicit');
const automatic = loadProfile('generic-automatic');

/** A plain append-only session: 2,000 system + 1,000 tools, then 500 new tokens per turn. */
function appendOnly(turnCount: number, gapMs: number, model: string): Session {
  const turns: Turn[] = [];
  for (let i = 0; i < turnCount; i++) {
    turns.push({
      startMs: i * gapMs,
      endMs: i * gapMs + 1_000,
      model,
      keep: i === 0 ? 0 : 2 + i,
      append:
        i === 0
          ? [
              { kind: 'system', tokens: 2_000, hash: 'sys' },
              { kind: 'tools', tokens: 1_000, hash: 'tools' },
              { kind: 'user', tokens: 500, hash: 'u0' },
            ]
          : [{ kind: 'tool_result', tokens: 500, hash: `u${String(i)}` }],
      outputTokens: 100,
    });
  }
  return { schema: TRACE_SCHEMA, id: 'append-only', turns };
}

describe('replay on hand-checked sessions', () => {
  it('writes the prompt once and reads it afterwards while the cache stays warm', () => {
    const ledger = replay(appendOnly(4, 60_000, 'syn-large'), explicit);
    expect(ledger.turns.map((t) => [t.freshTokens, t.cacheWriteTokens, t.cacheReadTokens])).toEqual(
      [
        [0, 3_500, 0],
        [0, 500, 3_500],
        [0, 500, 4_000],
        [0, 500, 4_500],
      ],
    );
    // Turn 0: 3,500 tokens written at $6.25/MTok plus 100 output tokens at $25/MTok.
    expect(ledger.turns[0]!.total).toBe(3_500 * 6_250_000 + 100 * 25_000_000);
    // Turn 1: 500 written, 3,500 read at $0.50/MTok.
    expect(ledger.turns[1]!.total).toBe(500 * 6_250_000 + 3_500 * 500_000 + 100 * 25_000_000);
    expect(ledger.switches).toBe(0);
  });

  it('pays the whole prompt again after the lifetime has passed', () => {
    const ledger = replay(appendOnly(3, 300_000, 'syn-large'), explicit);
    // The gap equals the 5-minute lifetime exactly, and an entry is dead at its expiry instant.
    expect(ledger.turns.map((t) => [t.cacheWriteTokens, t.cacheReadTokens])).toEqual([
      [3_500, 0],
      [4_000, 0],
      [4_500, 0],
    ]);
    const warm = replay(appendOnly(3, 299_999, 'syn-large'), explicit);
    expect(warm.turns.map((t) => t.cacheReadTokens)).toEqual([0, 3_500, 4_000]);
  });

  it('keeps the old model warm across a short detour and cold after a long one', () => {
    const session = appendOnly(4, 60_000, 'syn-large');
    const detour = reprice(
      session,
      ['syn-large', 'syn-medium', 'syn-medium', 'syn-large'],
      explicit,
    );
    // Turn 3 returns to syn-large 180 s after its last use: the 3,500-token entry is still alive.
    expect(detour.turns[3]!.cacheReadTokens).toBe(3_500);
    expect(detour.turns[3]!.cacheWriteTokens).toBe(1_500);
    expect(detour.switches).toBe(2);
    const slow = reprice(
      appendOnly(4, 120_000, 'syn-large'),
      ['syn-large', 'syn-medium', 'syn-medium', 'syn-large'],
      explicit,
    );
    // 360 s away is past the 5-minute lifetime: everything is written again.
    expect(slow.turns[3]!.cacheReadTokens).toBe(0);
    expect(slow.turns[3]!.cacheWriteTokens).toBe(5_000);
  });

  it('reads the stable system/tools prefix after a compaction', () => {
    const session = appendOnly(3, 60_000, 'syn-large');
    session.turns.push({
      startMs: 180_000,
      endMs: 181_000,
      model: 'syn-large',
      keep: 2,
      append: [{ kind: 'summary', tokens: 400, hash: 'summary-1' }],
      outputTokens: 100,
      compaction: { droppedTokens: 1_500, summaryTokens: 400 },
    });
    const ledger = replay(session, explicit);
    expect(ledger.turns[3]!.cacheReadTokens).toBe(3_000);
    expect(ledger.turns[3]!.cacheWriteTokens).toBe(400);
  });

  it('bills automatic caching without a write premium and in 128-token steps', () => {
    const ledger = replay(appendOnly(3, 60_000, 'syn-auto-large'), automatic);
    // Turn 1 shares a 3,500-token prefix with turn 0: 1024 + 19 * 128 = 3,456 tokens are read.
    expect(ledger.turns.map((t) => [t.freshTokens, t.cacheWriteTokens, t.cacheReadTokens])).toEqual(
      [
        [3_500, 0, 0],
        [544, 0, 3_456],
        [532, 0, 3_968],
      ],
    );
  });

  it('does not cache prompts below the minimum cacheable length', () => {
    const session = validateSession({
      schema: TRACE_SCHEMA,
      id: 'tiny',
      turns: [0, 1].map((i) => ({
        startMs: i * 1_000,
        endMs: i * 1_000 + 10,
        model: 'syn-small',
        segments: [{ kind: 'system', tokens: 600, hash: 'sys' }],
        outputTokens: 10,
      })),
    });
    const ledger = replay(session, explicit);
    expect(ledger.turns.map((t) => [t.freshTokens, t.cacheWriteTokens, t.cacheReadTokens])).toEqual(
      [
        [600, 0, 0],
        [600, 0, 0],
      ],
    );
  });

  it('prices keep-alive pings and lets them carry a cache across a long gap', () => {
    const session = appendOnly(2, 500_000, 'syn-large');
    const cold = replay(session, explicit);
    expect(cold.turns[1]!.cacheReadTokens).toBe(0);
    const kept = replay(session, explicit, {
      keepAlives: [
        { afterTurn: 0, atMs: 250_000, model: 'syn-large' },
        { afterTurn: 0, atMs: 490_000, model: 'syn-large' },
      ],
    });
    expect(kept.turns[1]!.cacheReadTokens).toBe(3_500);
    expect(kept.keepAlives.map((k) => k.cacheReadTokens)).toEqual([3_500, 3_500]);
    // Each ping: 3,500 tokens at the read price plus one output token.
    expect(kept.keepAlives[0]!.total).toBe(3_500 * 500_000 + 25_000_000);
    expect(kept.totals.total).toBe(
      kept.turns[0]!.total +
        kept.turns[1]!.total +
        kept.keepAlives[0]!.total +
        kept.keepAlives[1]!.total,
    );
    // A ping sent after the entry died finds nothing and is free.
    const late = replay(session, explicit, {
      keepAlives: [{ afterTurn: 0, atMs: 300_000, model: 'syn-large' }],
    });
    expect(late.keepAlives[0]!.total).toBe(0);
    expect(late.turns[1]!.cacheReadTokens).toBe(0);
  });
});

const runs = Number(process.env['WARM_PREFIX_FC_RUNS'] ?? 2000);

describe('ledger properties', () => {
  it('matches the reference simulator turn by turn on random traces and profiles', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 10, maxModels: 3, mixedLifetimes: true }),
        ({ profile, session, assumptions }) => {
          const ledger = replay(session, profile, assumptions);
          const ref = referenceReplay(
            session,
            session.turns.map((t) => t.model),
            profile,
            assumptions,
          );
          expect(
            ledger.turns.map((t) => [
              t.cacheReadTokens,
              t.cacheWriteTokens,
              t.freshTokens,
              t.total,
            ]),
          ).toEqual(ref.map((r) => [r.read, r.write, r.fresh, r.cost]));
        },
      ),
      { numRuns: runs },
    );
  });

  it('is non-negative, token-conserving and additive over turns', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 10, maxModels: 3, mixedLifetimes: true }),
        ({ profile, session, assumptions }) => {
          const ledger = replay(session, profile, assumptions);
          let sum = 0;
          for (const t of ledger.turns) {
            expect(t.freshTokens).toBeGreaterThanOrEqual(0);
            expect(t.cacheWriteTokens).toBeGreaterThanOrEqual(0);
            expect(t.cacheReadTokens).toBeGreaterThanOrEqual(0);
            expect(t.freshTokens + t.cacheWriteTokens + t.cacheReadTokens).toBe(t.promptTokens);
            expect(t.total).toBeGreaterThanOrEqual(0);
            expect(t.total).toBe(
              t.inputCost + t.cacheWriteCost + t.cacheReadCost + t.outputCost + t.penaltyCost,
            );
            expect(Number.isSafeInteger(t.total)).toBe(true);
            sum += t.total;
          }
          expect(ledger.totals.total).toBe(sum);
          // Additivity: the first k turns cost the same whether or not later turns exist.
          const k = Math.floor(session.turns.length / 2);
          const head = replay(
            { ...session, turns: session.turns.slice(0, k) },
            profile,
            assumptions,
          );
          expect(head.turns.map((t) => t.total)).toEqual(
            ledger.turns.slice(0, k).map((t) => t.total),
          );
        },
      ),
      { numRuns: runs },
    );
  });

  it('never writes an unchanged prefix twice inside its lifetime when the model does not change', () => {
    const singleModel = (p: Profile): Profile => ({ ...p, models: p.models.slice(0, 1) });
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 30 }),
        fc.array(fc.integer({ min: 0, max: 299_999 }), { minLength: 30, maxLength: 30 }),
        fc.array(fc.integer({ min: 0, max: 4_000 }), { minLength: 30, maxLength: 30 }),
        fc.boolean(),
        (n, gaps, sizes, long) => {
          const turns: Turn[] = [];
          let clock = 0;
          for (let i = 0; i < n; i++) {
            clock += gaps[i]!;
            turns.push({
              startMs: clock,
              endMs: clock,
              model: 'syn-medium',
              keep: i === 0 ? 0 : i + 1,
              append:
                i === 0
                  ? [
                      { kind: 'system', tokens: 1_500, hash: 'sys' },
                      { kind: 'user', tokens: sizes[0]!, hash: 'u0' },
                    ]
                  : [{ kind: 'tool_result', tokens: sizes[i]!, hash: `u${String(i)}` }],
              outputTokens: 50,
            });
          }
          const session: Session = { schema: TRACE_SCHEMA, id: 'warm', turns };
          const ledger = replay(
            session,
            singleModel({ ...explicit, models: [explicit.models[1]!] }),
            {
              lifetime: long ? '1h' : '5m',
            },
          );
          // Every gap is shorter than the lifetime, so each token is written exactly once:
          // a turn writes what it appended and reads everything that came before.
          let before = 0;
          ledger.turns.forEach((t, i) => {
            const appended = i === 0 ? 1_500 + sizes[0]! : sizes[i]!;
            expect(t.cacheWriteTokens).toBe(appended);
            expect(t.cacheReadTokens).toBe(before);
            before += appended;
          });
          expect(ledger.turns.reduce((s, t) => s + t.cacheWriteTokens, 0)).toBe(before);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('prices the recorded assignment identically through replay and reprice', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 8, maxModels: 3, mixedLifetimes: true }),
        ({ profile, session, assumptions }) => {
          const a = replay(session, profile, assumptions);
          const b = reprice(
            session,
            session.turns.map((t) => t.model),
            profile,
            assumptions,
          );
          expect(b).toEqual(a);
        },
      ),
      { numRuns: 300 },
    );
  });
});
