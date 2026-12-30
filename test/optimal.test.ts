import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { InfeasibleError, loadProfile, reprice, TRACE_SCHEMA } from '../src/index.js';
import type { Session, Turn } from '../src/index.js';
import { bruteForceSchedule, optimalSchedule } from '../src/optimal.js';
import { arbInstance } from './arbitraries.js';
import { referenceReplay } from './reference.js';

const explicit = loadProfile('generic-explicit');
const scale = Number(process.env['WARM_PREFIX_FC_SCALE'] ?? 1);

/** Append-only session with a fixed gap; `tiers[i]` is the minimum tier of turn i. */
function session(gapMs: number, tiers: readonly (number | undefined)[], growth = 800): Session {
  const turns: Turn[] = tiers.map((tier, i) => {
    const turn: Turn = {
      startMs: i * gapMs,
      endMs: i * gapMs + 1_000,
      model: 'syn-large',
      keep: i === 0 ? 0 : 2 + i,
      append:
        i === 0
          ? [
              { kind: 'system', tokens: 6_000, hash: 'sys' },
              { kind: 'tools', tokens: 4_000, hash: 'tools' },
              { kind: 'user', tokens: growth, hash: 'u0' },
            ]
          : [{ kind: 'tool_result', tokens: growth, hash: `u${String(i)}` }],
      outputTokens: 200,
    };
    if (tier !== undefined) turn.minTier = tier;
    return turn;
  });
  return { schema: TRACE_SCHEMA, id: 'case', turns };
}

describe('optimalSchedule on hand-checked cases', () => {
  /*
   * Five turns 30 s apart, prompts of 10,800 / 11,600 / 12,400 / 13,200 / 14,000 tokens, 200
   * output tokens each. Only turn 2 may leave the frontier model. In micro-dollars:
   *
   *   all on syn-large     72,500 + 15,400 + 15,800 + 16,200 + 16,600            = 136,500
   *   turn 2 on syn-medium 72,500 + 15,400 + 16,500 + 20,800 + 16,600            = 141,800
   *     turn 2: 12,400 written at $1.25 + 200 output at $5                       =  16,500
   *     turn 3: back on large, 11,600 read at $0.50 + 1,600 written at $6.25
   *             + 200 output at $25                                              =  20,800
   *   turn 2 on syn-small  72,500 + 15,400 +  3,300 + 20,800 + 16,600            = 128,600
   *     turn 2: 12,400 written at $0.25 + 200 output at $1                       =   3,300
   *
   * So a one-turn detour does not pay through the mid-tier model (its cold write alone costs
   * more than the warm turn it replaces) but does pay through the small one.
   */
  it('prices a one-turn detour exactly: not worth it via the mid model, worth it via the small one', () => {
    const s = session(30_000, [3, 3, 1, 3, 3]);
    const two = optimalSchedule(s, explicit, { models: ['syn-large', 'syn-medium'] });
    expect(two.assignment).toEqual(Array(5).fill('syn-large'));
    expect(two.total).toBe(136_500_000_000);
    expect(
      reprice(s, ['syn-large', 'syn-large', 'syn-medium', 'syn-large', 'syn-large'], explicit)
        .totals.total,
    ).toBe(141_800_000_000);
    const three = optimalSchedule(s, explicit);
    expect(three.assignment).toEqual([
      'syn-large',
      'syn-large',
      'syn-small',
      'syn-large',
      'syn-large',
    ]);
    expect(three.total).toBe(128_600_000_000);
  });

  /*
   * Fourteen turns 30 s apart; only the first and the last need the frontier model. Running
   * turns 1-12 on the small model leaves the frontier cache unused for 390 s, past its
   * 5-minute lifetime, so turn 13 would rewrite 21,200 tokens at $6.25/MTok. The optimum
   * instead runs turn 4 (at 120 s) on the frontier model: it reads the 10,800-token entry of
   * turn 0, extends it, and keeps it alive until 420 s, which covers turn 13 at 390 s. Turn 4
   * is the earliest turn that still reaches turn 13, and earlier is cheaper because less has
   * to be read at frontier prices.
   */
  it('runs one easy turn on the frontier model to keep its cache alive for the return', () => {
    const tiers = [3, ...Array<number>(12).fill(1), 3];
    const s = session(30_000, tiers);
    const best = optimalSchedule(s, explicit);
    const expected = Array<string>(14).fill('syn-small');
    expected[0] = expected[4] = expected[13] = 'syn-large';
    expect(best.assignment).toEqual(expected);
    expect(best.total).toBe(170_352_000_000);
    const coldReturn = ['syn-large', ...Array<string>(12).fill('syn-small'), 'syn-large'];
    expect(reprice(s, coldReturn, explicit).totals.total).toBe(220_932_000_000);
    expect(reprice(s, Array<string>(14).fill('syn-large'), explicit).totals.total).toBe(
      303_900_000_000,
    );
  });

  it('respects the allowed model list and reports infeasible turns', () => {
    const s = session(30_000, [1, 1, 3, 1]);
    const best = optimalSchedule(s, explicit, { models: ['syn-large', 'syn-medium'] });
    expect(best.assignment.includes('syn-small')).toBe(false);
    expect(() =>
      optimalSchedule(s, explicit, { models: ['syn-small', 'syn-medium'] }),
    ).toThrowError(InfeasibleError);
    expect(() => bruteForceSchedule(s, explicit, { models: ['syn-small'] })).toThrowError(
      InfeasibleError,
    );
  });

  it('lets a below-tier model run at a surcharge under the penalty policy', () => {
    const s = session(30_000, Array<number>(10).fill(3));
    const hard = optimalSchedule(s, explicit);
    expect(hard.assignment.every((m) => m === 'syn-large')).toBe(true);
    const soft = optimalSchedule(s, explicit, { tierPolicy: 'penalty', retryPenaltyPermille: 500 });
    // A 50% surcharge on a model that costs a fifth is still far cheaper.
    expect(soft.assignment.every((m) => m !== 'syn-large')).toBe(true);
    expect(soft.total).toBeLessThan(hard.total);
    expect(soft.ledger.totals.penalty).toBeGreaterThan(0);
  });

  it('handles an empty session and refuses keep-alives', () => {
    const empty: Session = { schema: TRACE_SCHEMA, id: 'empty', turns: [] };
    expect(optimalSchedule(empty, explicit).total).toBe(0);
    expect(() =>
      optimalSchedule(session(1_000, [1]), explicit, {
        keepAlives: [{ afterTurn: 0, atMs: 5, model: 'syn-small' }],
      }),
    ).toThrowError('keep-alives');
  });

  /*
   * A case built to break dominance pruning that forgets expiry. The prompt is the same
   * 10,800 tokens on every turn, so every state holds the same prefixes and states differ only
   * in when their entries expire. Turns at 0 s, 100 s, 290 s and 390 s; the first and the last
   * need the frontier model, and its entry must survive from 0 s to 390 s on a 300 s lifetime.
   *
   * After turn 1 the schedule L,S is cheaper than L,L and holds a frontier entry for the same
   * prefix, but one that expires at 300 s instead of 400 s. Both are still alive when turn 2
   * starts, so only the expiry tells them apart:
   *
   *   L L S L   72,500 + 7,900 +  3,000 + 10,400 = 93,800   (optimal: refresh early, cheap output)
   *   L S L L   72,500 + 2,800 + 12,900 + 10,400 = 98,600   (best continuation of L,S)
   *
   * in micro-dollars. A scheduler that lets L,S dominate L,L returns 98,600.
   */
  it('keeps a costlier state whose cache expires later', () => {
    const outputs = [200, 100, 300, 200];
    const starts = [0, 100_000, 290_000, 390_000];
    const turns: Turn[] = starts.map((startMs, i) => {
      const turn: Turn = {
        startMs,
        endMs: startMs + 1_000,
        model: 'syn-large',
        keep: i === 0 ? 0 : 3,
        append:
          i === 0
            ? [
                { kind: 'system', tokens: 6_000, hash: 'sys' },
                { kind: 'tools', tokens: 4_000, hash: 'tools' },
                { kind: 'user', tokens: 800, hash: 'u0' },
              ]
            : [],
        outputTokens: outputs[i]!,
      };
      if (i === 0 || i === 3) turn.minTier = 3;
      return turn;
    });
    const s: Session = { schema: TRACE_SCHEMA, id: 'expiry', turns };
    const models = ['syn-large', 'syn-small'];
    const best = optimalSchedule(s, explicit, { models });
    expect(best.assignment).toEqual(['syn-large', 'syn-large', 'syn-small', 'syn-large']);
    expect(best.total).toBe(93_800_000_000);
    expect(best.total).toBe(bruteForceSchedule(s, explicit, { models }).total);
    expect(
      reprice(s, ['syn-large', 'syn-small', 'syn-large', 'syn-large'], explicit).totals.total,
    ).toBe(98_600_000_000);
  });

  it('refuses brute force on instances that are too large', () => {
    expect(() =>
      bruteForceSchedule(session(1_000, Array<number>(40).fill(1)), explicit),
    ).toThrowError(RangeError);
  });
});

describe('optimalSchedule is exact', () => {
  it('equals brute-force enumeration on random instances with one lifetime class', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 8, maxModels: 3, mixedLifetimes: false }), (inst) => {
        const dp = optimalSchedule(inst.session, inst.profile, inst.assumptions);
        const bf = bruteForceSchedule(inst.session, inst.profile, inst.assumptions);
        expect(dp.total).toBe(bf.total);
        // The schedule the DP returns really costs what it claims.
        expect(
          reprice(inst.session, dp.assignment, inst.profile, inst.assumptions).totals.total,
        ).toBe(dp.total);
      }),
      { numRuns: 5000 * scale },
    );
  });

  it('equals brute-force enumeration when lifetime classes vary by turn', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 8, maxModels: 3, mixedLifetimes: true }), (inst) => {
        const dp = optimalSchedule(inst.session, inst.profile, inst.assumptions);
        const bf = bruteForceSchedule(inst.session, inst.profile, inst.assumptions);
        expect(dp.total).toBe(bf.total);
      }),
      { numRuns: 5000 * scale },
    );
  });

  it('equals brute-force enumeration on instances of up to 12 turns and 3 models', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 12, maxModels: 3, mixedLifetimes: false }), (inst) => {
        const dp = optimalSchedule(inst.session, inst.profile, inst.assumptions);
        const bf = bruteForceSchedule(inst.session, inst.profile, inst.assumptions);
        expect(dp.total).toBe(bf.total);
      }),
      { numRuns: 300 * scale },
    );
  });

  it('equals enumeration through the independent reference simulator', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 5, maxModels: 3, mixedLifetimes: false }), (inst) => {
        const { session: s, profile, assumptions } = inst;
        const n = s.turns.length;
        const ids = profile.models.map((m) => m.id);
        let best = Infinity;
        const pick = new Array<string>(n);
        const walk = (t: number): void => {
          if (t === n) {
            const rows = referenceReplay(s, pick, profile, assumptions);
            best = Math.min(
              best,
              rows.reduce((sum, r) => sum + r.cost, 0),
            );
            return;
          }
          for (const model of profile.models) {
            const need = s.turns[t]!.minTier;
            if (assumptions.tierPolicy !== 'penalty' && need !== undefined && model.tier < need)
              continue;
            pick[t] = model.id;
            walk(t + 1);
          }
        };
        walk(0);
        expect(ids.length).toBeGreaterThan(0);
        expect(optimalSchedule(s, profile, assumptions).total).toBe(best);
      }),
      { numRuns: 1500 * scale },
    );
  });

  it('never costs more than any single-model schedule or the recorded one', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 14, maxModels: 3, mixedLifetimes: false }), (inst) => {
        const { session: s, profile, assumptions } = inst;
        const dp = optimalSchedule(s, profile, assumptions);
        const recorded = reprice(
          s,
          s.turns.map((t) => t.model),
          profile,
          assumptions,
        );
        expect(dp.total).toBeLessThanOrEqual(recorded.totals.total);
        if (assumptions.tierPolicy === 'penalty') {
          for (const m of profile.models) {
            const fixed = reprice(
              s,
              Array<string>(s.turns.length).fill(m.id),
              profile,
              assumptions,
            );
            expect(dp.total).toBeLessThanOrEqual(fixed.totals.total);
          }
        }
      }),
      { numRuns: 500 * scale },
    );
  });
});
