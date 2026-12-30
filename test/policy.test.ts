/**
 * Online policies: each one is checked for what it is supposed to do on a hand-built session,
 * and all of them for the properties any online policy must have (feasible choices, priced
 * like reprice, never better than the hindsight optimum, no use of later turns).
 */
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  alwaysFrontier,
  breakEvenPolicy,
  breakEvenSurvivalPolicy,
  cacheBlind,
  compactionOnly,
  expectedRemaining,
  fitSurvival,
  InfeasibleError,
  loadProfile,
  makePolicy,
  optimalSchedule,
  POLICY_KINDS,
  regret,
  reprice,
  runLengths,
  runPolicy,
  survival,
  TRACE_SCHEMA,
} from '../src/index.js';
import type { Policy, Session, Turn } from '../src/index.js';
import { arbInstance, type Instance } from './arbitraries.js';

const explicit = loadProfile('generic-explicit');
const scale = Number(process.env['WARM_PREFIX_FC_SCALE'] ?? '1');

/** tiers[i] is the minimum tier of turn i; `rewriteAt` turns drop the history to a summary. */
function phased(tiers: number[], rewriteAt: number[] = [], gapMs = 20_000): Session {
  const turns: Turn[] = [];
  let segments = 0;
  tiers.forEach((minTier, i) => {
    const turn: Turn = {
      startMs: i * gapMs,
      endMs: i * gapMs + 2_000,
      model: 'syn-large',
      keep: segments,
      append: [],
      outputTokens: 300,
      minTier,
    };
    if (i === 0) {
      turn.append = [
        { kind: 'system', tokens: 4_000, hash: 'sys' },
        { kind: 'tools', tokens: 6_000, hash: 'tools' },
        { kind: 'user', tokens: 20_000, hash: 'u0' },
      ];
    } else if (rewriteAt.includes(i)) {
      turn.keep = 2;
      turn.append = [{ kind: 'summary', tokens: 3_000, hash: `sum${String(i)}` }];
    } else {
      turn.append = [{ kind: 'tool_result', tokens: 1_000, hash: `r${String(i)}` }];
    }
    segments = turn.keep + turn.append.length;
    turns.push(turn);
  });
  return { schema: TRACE_SCHEMA, id: 'phased', turns };
}

const L = 'syn-large';
const S = 'syn-small';
const rep = (id: string, n: number): string[] => Array<string>(n).fill(id);

describe('policies on a hand-built session', () => {
  // One hard turn, fourteen easy ones, one hard turn.
  const s = phased([3, ...Array<number>(14).fill(1), 3]);

  it('always-frontier runs everything on the highest tier', () => {
    const run = runPolicy(s, alwaysFrontier, explicit);
    expect(run.assignment).toEqual(rep(L, 16));
    expect(run.ledger.totals.total).toBe(reprice(s, rep(L, 16), explicit).totals.total);
    expect(run.ledger.switches).toBe(0);
  });

  it('cache-blind takes the cheapest allowed model on every turn', () => {
    const run = runPolicy(s, cacheBlind, explicit);
    expect(run.assignment).toEqual([L, ...rep(S, 14), L]);
    expect(run.ledger.switches).toBe(2);
    // One hard turn in every three, 110 s apart: each detour lasts 330 s, the frontier entry
    // expires, and every hard turn writes the whole prompt again. Staying would have read it.
    const tiers = [3, 1, 1, 3, 1, 1, 3, 1, 1, 3, 1, 1, 3];
    const blind = regret(phased(tiers, [], 110_000), cacheBlind, explicit);
    const frontier = regret(phased(tiers, [], 110_000), alwaysFrontier, explicit);
    expect(blind.switches).toBe(8);
    expect(blind.cost).toBeGreaterThan(frontier.cost);
    // The same session 20 s apart: the frontier entry survives each detour and routing pays.
    expect(regret(phased(tiers), cacheBlind, explicit).cost).toBeLessThan(
      regret(phased(tiers), alwaysFrontier, explicit).cost,
    );
  });

  it('compaction-only moves down at a rewrite and up when it must', () => {
    expect(runPolicy(s, compactionOnly, explicit).assignment).toEqual(rep(L, 16));
    const rewritten = phased([3, ...Array<number>(14).fill(1), 3], [6]);
    expect(runPolicy(rewritten, compactionOnly, explicit).assignment).toEqual([
      ...rep(L, 6),
      ...rep(S, 9),
      L,
    ]);
  });

  it('break-even leaves the frontier when the stretch pays for the way back', () => {
    const long = runPolicy(s, breakEvenPolicy(40, 0.25), explicit);
    expect(long.assignment).toEqual([L, ...rep(S, 14), L]);
    // Even a one-turn detour pays while the frontier entry survives it: 20 s gaps.
    expect(runPolicy(s, breakEvenPolicy(1, 0.25), explicit).assignment).toEqual(long.assignment);
    // 200 s gaps and an expected stretch of two turns: the entry would be gone on return
    // (400 s > 300 s) and re-writing 32,000 tokens costs more than two cheap turns save.
    const slow = phased([3, ...Array<number>(14).fill(1), 3], [], 200_000);
    expect(runPolicy(slow, breakEvenPolicy(2, 0.25), explicit).assignment).toEqual(rep(L, 16));
    // A higher hysteresis can only make it stay.
    expect(runPolicy(s, breakEvenPolicy(40, 1e9), explicit).assignment).toEqual(rep(L, 16));
  });

  it('break-even counts the time since the last request to the model it would leave', () => {
    // One-turn detours, 200 s between requests. The frontier entry was refreshed 200 s before
    // the detour and would be read again 200 s after it: 400 s in all, and it lives 300 s.
    // Coming back costs a full rewrite, far more than one cheap turn saves.
    const tiers = [3];
    for (let i = 0; i < 6; i++) tiers.push(1, 3);
    const alternating = phased(tiers, [], 200_000);
    const exact = breakEvenPolicy(1, 0.25); // a horizon of one turn is exactly right here
    expect(runPolicy(alternating, exact, explicit).assignment).toEqual(rep(L, 13));
    expect(regret(alternating, exact, explicit).regret).toBe(0);
    // 140 s between requests: the round trip takes 280 s, the entry is still there on the
    // way back, and every detour pays.
    const quick = phased(tiers, [], 140_000);
    const detours = runPolicy(quick, exact, explicit);
    expect(detours.assignment).toEqual([L, ...Array.from({ length: 6 }, () => [S, L]).flat()]);
    expect(detours.ledger.totals.total).toBeLessThan(
      runPolicy(quick, alwaysFrontier, explicit).ledger.totals.total,
    );
    expect(regret(quick, exact, explicit).regret).toBe(0);
  });

  it('break-even-survival uses run lengths learnt from a corpus', () => {
    const corpus = [s, phased([3, 1, 3, 1, 3]), phased([3, ...Array<number>(30).fill(1)])];
    const curve = fitSurvival(corpus, [1, 2, 3]);
    expect(curve.runs['1']).toEqual([1, 1, 14, 30]);
    expect(curve.runs['3']).toEqual([5, 16, 31]);
    expect(runLengths(s, 1)).toEqual([14]);
    // Of the runs that reach age 2, 14 and 30 remain: (13 + 29) / 2.
    expect(expectedRemaining(curve, 1, 2)).toBe(21);
    expect(expectedRemaining(curve, 1, 1)).toBe((1 + 1 + 14 + 30) / 4);
    expect(expectedRemaining(curve, 1, 31)).toBe(1);
    expect(expectedRemaining(curve, 2, 1)).toBe(expectedRemaining(curve, 1, 1));
    expect(expectedRemaining(curve, 7, 1)).toBe(1);
    expect(survival(curve, 1, 2)).toBe(0.5);
    const run = runPolicy(s, breakEvenSurvivalPolicy(curve), explicit);
    expect(run.policy).toBe('break-even-survival');
    expect(run.ledger.totals.total).toBe(reprice(s, run.assignment, explicit).totals.total);
  });

  it('regret is the distance to the hindsight optimum', () => {
    const best = optimalSchedule(s, explicit);
    for (const policy of [alwaysFrontier, cacheBlind, compactionOnly, breakEvenPolicy()]) {
      const r = regret(s, policy, explicit);
      expect(r.optimal).toBe(best.total);
      expect(r.regret).toBe(r.cost - best.total);
      expect(r.regret).toBeGreaterThanOrEqual(0);
      expect(r.ratio).toBe(r.cost / best.total);
      expect(r.optimalAssignment).toEqual(best.assignment);
    }
  });

  it('builds policies from plain data and rejects bad choices', () => {
    expect(
      POLICY_KINDS.map(
        (kind) =>
          makePolicy(
            kind === 'break-even-survival' ? { kind, curve: fitSurvival([s], [1, 3]) } : { kind },
          ).name,
      ),
    ).toEqual([...POLICY_KINDS]);
    const rogue: Policy = { name: 'rogue', choose: () => 'no-such-model' };
    expect(() => runPolicy(s, rogue, explicit)).toThrowError(RangeError);
    const lazy: Policy = { name: 'lazy', choose: () => S };
    expect(() => runPolicy(s, lazy, explicit)).toThrowError(InfeasibleError);
    expect(() =>
      runPolicy(s, cacheBlind, explicit, { keepAlives: [{ afterTurn: 0, atMs: 1, model: L }] }),
    ).toThrowError(RangeError);
    // Restricting the models restricts the policy.
    expect(runPolicy(s, cacheBlind, explicit, { models: [L, 'syn-medium'] }).assignment).toEqual([
      L,
      ...rep('syn-medium', 14),
      L,
    ]);
    // Under the penalty policy a below-tier model is allowed and carries the surcharge.
    const soft = runPolicy(s, cacheBlind, explicit, {
      tierPolicy: 'penalty',
      retryPenaltyPermille: 100,
    });
    expect(soft.assignment).toEqual(rep(S, 16));
    expect(soft.ledger.totals.penalty).toBeGreaterThan(0);
  });
});

describe('two models that read at the same price per recorded token', () => {
  // m1 reads at 200,000 with 0.9 tokens per recorded token, m2 at 180,000 with one. The
  // quadratic term of their cost difference is zero in exact arithmetic and a rounding residue
  // in floating point, which puts a root of the break-even polynomial at 4.5e18 turns. The
  // closed-form search used to step through the integers there, which does not end past 2^53.
  // The instance is the one the property test below found with seed 236.
  const instance = JSON.parse(
    readFileSync(new URL('./fixtures/policy-equal-read-price.json', import.meta.url), 'utf8'),
  ) as Instance;

  it('lets every policy finish, priced like reprice and never below the optimum', () => {
    const { profile, session, assumptions } = instance;
    const best = optimalSchedule(session, profile, assumptions).total;
    const curve = fitSurvival([session], [1, 2, 3]);
    const policies = [
      alwaysFrontier,
      cacheBlind,
      compactionOnly,
      breakEvenPolicy(4, 0.25),
      breakEvenSurvivalPolicy(curve, 0),
      makePolicy({ kind: 'break-even-bayes' }),
    ];
    for (const p of policies) {
      const run = runPolicy(session, p, profile, assumptions);
      expect(run.ledger.totals.total).toBe(
        reprice(session, run.assignment, profile, assumptions).totals.total,
      );
      expect(run.ledger.totals.total).toBeGreaterThanOrEqual(best);
    }
  });
});

describe('every policy, on random instances', () => {
  it('chooses feasible models, is priced like reprice, and never beats the optimum', () => {
    fc.assert(
      fc.property(arbInstance({ maxTurns: 8, maxModels: 3, mixedLifetimes: true }), (inst) => {
        const curve = fitSurvival([inst.session], [1, 2, 3]);
        const policies = [
          alwaysFrontier,
          cacheBlind,
          compactionOnly,
          breakEvenPolicy(4, 0.25),
          breakEvenSurvivalPolicy(curve, 0),
        ];
        let best: number;
        try {
          best = optimalSchedule(inst.session, inst.profile, inst.assumptions).total;
        } catch (e) {
          expect(e).toBeInstanceOf(InfeasibleError);
          for (const p of policies.slice(1)) {
            expect(() => runPolicy(inst.session, p, inst.profile, inst.assumptions)).toThrowError(
              InfeasibleError,
            );
          }
          return;
        }
        for (const p of policies) {
          const run = runPolicy(inst.session, p, inst.profile, inst.assumptions);
          expect(run.ledger.totals.total).toBe(
            reprice(inst.session, run.assignment, inst.profile, inst.assumptions).totals.total,
          );
          expect(run.ledger.totals.total).toBeGreaterThanOrEqual(best);
          // Online: the choices for the first k turns do not depend on what comes after.
          const k = Math.floor(inst.session.turns.length / 2);
          const head = { ...inst.session, turns: inst.session.turns.slice(0, k) };
          expect(runPolicy(head, p, inst.profile, inst.assumptions).assignment).toEqual(
            run.assignment.slice(0, k),
          );
        }
      }),
      { numRuns: 1_500 * scale },
    );
  });
});
