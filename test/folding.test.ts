/**
 * Entry folding in the replay simulator (docs/DESIGN.md, D29): the simulator with folding must
 * produce the same ledger, the same quotes and the same warm-prefix answers as the simulator
 * that keeps every entry, turn by turn and keep-alive by keep-alive.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { modelIndexOf, prepare, replay, Simulator, type Pricing } from '../src/ledger.js';
import { loadProfile } from '../src/profile.js';
import {
  TRACE_SCHEMA,
  type Assumptions,
  type Profile,
  type Segment,
  type Session,
  type Turn,
} from '../src/types.js';
import { arbInstance, arbProfile, buildSession, type Instance } from './arbitraries.js';

const runs = Number(process.env['WARM_PREFIX_FC_RUNS'] ?? 2000);

interface PingRecipe {
  turn: number;
  model: number;
  /** Position inside the gap after the turn, 0 = the turn's start, 1 = the next turn's start. */
  at: number;
}

const arbPings: fc.Arbitrary<PingRecipe[]> = fc.array(
  fc.record({
    turn: fc.nat(),
    model: fc.nat(),
    at: fc.constantFrom(0, 0.001, 0.25, 0.5, 0.75, 0.999, 1),
  }),
  { maxLength: 12 },
);

interface Trace {
  ledger: unknown;
  views: unknown[];
  pings: unknown[];
  tracked: number;
}

/** Runs the recorded assignment with the given keep-alives and records everything a caller can see. */
function drive(px: Pricing, recipes: readonly PingRecipe[], fold: boolean): Trace {
  const n = px.session.turns.length;
  const sim = new Simulator(px, { fold });
  const views: unknown[] = [];
  const pings: unknown[] = [];
  let tracked = 0;
  for (let t = 0; t < n; t++) {
    const tail = px.tree.turnTail[t]!;
    const now = px.times.start[t]!;
    views.push(
      px.models.map((_, m) => {
        const q = sim.quote(m);
        return [
          q.read,
          q.write,
          q.fresh,
          q.total,
          q.feasible,
          sim.warmTokens(m, tail, now),
          sim.warmUntil(m, tail, now),
        ];
      }),
    );
    sim.runTurn(modelIndexOf(px, px.session.turns[t]!.model));
    const lo = px.times.start[t]!;
    const hi = t + 1 < n ? px.times.start[t + 1]! : lo + 7_200_000;
    const due = recipes
      .filter((p) => p.turn % n === t)
      .map((p) => ({ model: p.model % px.models.length, atMs: lo + Math.round(p.at * (hi - lo)) }))
      .sort((a, b) => a.atMs - b.atMs);
    for (const p of due) pings.push(sim.ping(p.model, p.atMs));
    tracked += sim.entries.reduce((sum, list) => sum + list.length, 0);
  }
  return { ledger: sim.ledger(), views, pings, tracked };
}

function sameWithAndWithoutFolding(i: Instance, recipes: readonly PingRecipe[]): boolean {
  const px = prepare(i.session, i.profile, i.assumptions);
  const folded = drive(px, recipes, true);
  const plain = drive(px, recipes, false);
  expect(folded.pings).toEqual(plain.pings);
  expect(folded.views).toEqual(plain.views);
  expect(folded.ledger).toEqual(plain.ledger);
  expect(folded.tracked).toBeLessThanOrEqual(plain.tracked);
  return folded.tracked < plain.tracked;
}

/**
 * Sessions that mostly append with short gaps under an explicit cache: the shape in which
 * entries pile up and folding has work to do. Rewinds, empty blocks, both placements and mixed
 * lifetime classes stay in.
 */
const arbGrowing: fc.Arbitrary<Instance> = arbProfile(3)
  .filter((p) => p.cache.mode === 'explicit')
  .chain((profile) =>
    fc
      .record({
        recipes: fc.array(
          fc.record({
            cut: fc.oneof(
              { weight: 8, arbitrary: fc.constant(undefined) },
              { weight: 1, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
            ),
            append: fc.array(
              fc.record({
                hash: fc.integer({ min: 0, max: 5 }),
                kind: fc.integer({ min: 0, max: 4 }),
              }),
              { maxLength: 3 },
            ),
            gap: fc.constantFrom(0, 1_000, 60_000, 240_000, 299_999, 300_000, 300_001, 3_600_001),
            duration: fc.constantFrom(0, 500, 30_000, 400_000),
            model: fc.constantFrom(0, 0, 0, 1, 2),
            minTier: fc.constant(undefined),
            outputTokens: fc.constantFrom(0, 250),
            lifetime: fc.constantFrom(undefined, undefined, undefined, 's', 'l'),
          }),
          { minLength: 2, maxLength: 14 },
        ),
        tokenTable: fc.array(fc.constantFrom(0, 1, 300, 800, 1024, 5000), {
          minLength: 6,
          maxLength: 6,
        }),
        anchored: fc.boolean(),
        mixed: fc.boolean(),
        style: fc.constantFrom<'random' | 'rewind'>('random', 'rewind'),
      })
      .map((r): Instance => {
        const assumptions: Assumptions = {
          placement: profile.cache.maxBreakpoints < 2 || !r.anchored ? 'tail' : 'anchored',
        };
        return {
          profile,
          session: buildSession(profile, r.recipes, r.tokenTable, r.mixed, r.style),
          assumptions,
        };
      }),
  );

describe('entry folding', () => {
  it('never changes a ledger, a quote or a keep-alive on random traces and profiles', () => {
    fc.assert(
      fc.property(
        arbInstance({ maxTurns: 12, maxModels: 3, mixedLifetimes: true }),
        arbPings,
        (i, pings) => {
          sameWithAndWithoutFolding(i, pings);
        },
      ),
      { numRuns: runs },
    );
  });

  it('never changes anything on sessions that mostly append, where it does fold', () => {
    let folded = 0;
    let total = 0;
    fc.assert(
      fc.property(arbGrowing, arbPings, (i, pings) => {
        total++;
        if (sameWithAndWithoutFolding(i, pings)) folded++;
      }),
      { numRuns: runs },
    );
    // The property is not vacuous: folding removed entries in a large share of the cases.
    expect(folded / total).toBeGreaterThan(0.2);
  });

  const explicit = loadProfile('generic-explicit');
  const appendOnly = (n: number, system: boolean): Session => ({
    schema: TRACE_SCHEMA,
    id: 'append-only',
    turns: Array.from({ length: n }, (_, i) => ({
      startMs: i * 20_000,
      endMs: i * 20_000 + 5_000,
      model: 'syn-large',
      keep: i === 0 ? 0 : system ? i + 1 : i,
      append:
        i === 0
          ? [
              ...(system ? [{ kind: 'system' as const, tokens: 4000, hash: 'sys' }] : []),
              { kind: 'user' as const, tokens: 2000, hash: 'u0' },
            ]
          : [{ kind: 'tool_result' as const, tokens: 50, hash: `r${String(i)}` }],
      outputTokens: 30,
    })),
  });

  it('tracks a bounded number of entries on an append-only session and still counts them all', () => {
    for (const system of [true, false]) {
      const px = prepare(appendOnly(200, system), explicit);
      const sim = new Simulator(px);
      const plain = new Simulator(px, { fold: false });
      for (let t = 0; t < 200; t++) {
        const cost = sim.runTurn(0);
        expect(cost).toEqual(plain.runTurn(0));
        // One entry per turn's breakpoint, plus the system boundary: all still alive.
        expect(cost.cacheAfter[0]!.liveEntries).toBe(t + 1 + (system ? 1 : 0));
        expect(sim.entries[0]!.length).toBeLessThanOrEqual(system ? 2 : 1);
      }
      expect(plain.entries[0]!).toHaveLength(200 + (system ? 1 : 0));
    }
  });

  it('keeps an entry that a later prompt returns to', () => {
    // Turn 3 goes back to the prompt of turn 1, so turn 1's entry is not redundant after
    // turn 2 and must still be read then.
    const s = appendOnly(5, true);
    s.turns[3]!.keep = 3;
    s.turns[3]!.append = [{ kind: 'user', tokens: 70, hash: 'retry' }];
    s.turns[4]!.keep = 4;
    const px = prepare(s, explicit);
    const sim = new Simulator(px);
    const costs = [0, 1, 2, 3, 4].map(() => sim.runTurn(0));
    expect(costs[3]!.cacheReadTokens).toBe(4000 + 2000 + 50);
    expect(costs[3]!.cacheWriteTokens).toBe(70);
    expect(replay(s, explicit).turns).toEqual(costs);
  });

  it('does not fold an entry of another lifetime class, which a read refreshes for longer', () => {
    const MIN = 60_000;
    const blocks = (n: number, tag: string): Segment[] =>
      Array.from({ length: n }, (_, i) => ({
        kind: 'tool_result' as const,
        tokens: 100,
        hash: `${tag}${String(i)}`,
      }));
    const turn = (atMin: number, keep: number, append: Segment[], lifetime: string): Turn => ({
      startMs: atMin * MIN,
      endMs: atMin * MIN + 1_000,
      model: 'syn-large',
      keep,
      append,
      outputTokens: 10,
      lifetime,
    });
    // Turn 0 writes a one-hour entry. Turn 1 comes 55 minutes later with 21 more blocks, so
    // under tail placement the old entry is out of the lookback window: it is neither read
    // nor refreshed, and the new five-minute entry expires at the very same millisecond.
    // Turn 2 reads the new entry, which refreshes both, each for its own lifetime, and by
    // turn 3 only the one-hour entry is left.
    const s: Session = {
      schema: TRACE_SCHEMA,
      id: 'classes',
      turns: [
        turn(0, 0, [{ kind: 'user', tokens: 2000, hash: 'u0' }], '1h'),
        turn(55, 1, blocks(21, 'a'), '5m'),
        turn(56, 22, blocks(1, 'b'), '5m'),
        turn(66, 23, blocks(1, 'c'), '5m'),
      ],
    };
    const px = prepare(s, explicit, { placement: 'tail' });
    const sim = new Simulator(px);
    const plain = new Simulator(px, { fold: false });
    const costs = s.turns.map(() => sim.runTurn(0));
    expect(costs).toEqual(s.turns.map(() => plain.runTurn(0)));
    expect(costs.map((c) => c.cacheReadTokens)).toEqual([0, 0, 4100, 0]);
    expect(costs.map((c) => c.cacheAfter[0]!.liveEntries)).toEqual([1, 2, 3, 2]);
    // The one-hour entry, refreshed at minute 56, outlives the entry written at minute 66.
    expect(costs[3]!.cacheAfter[0]!.expiresAtMs).toBe(66 * MIN + 5 * MIN);
    expect(Math.max(...plain.entries[0]!.map((e) => e.exp))).toBe(56 * MIN + 60 * MIN);
    expect(sim.entries).toEqual(plain.entries);
  });

  const MIN = 60_000;
  const block = (kind: Segment['kind'], tokens: number, hash: string): Segment => ({
    kind,
    tokens,
    hash,
  });
  const results = (n: number, tag: string): Segment[] =>
    Array.from({ length: n }, (_, i) => block('tool_result', 100, `${tag}${String(i)}`));
  const at = (minute: number, keep: number, append: Segment[], lifetime = '5m'): Turn => ({
    startMs: minute * MIN,
    endMs: minute * MIN + 1_000,
    model: 'syn-large',
    keep,
    append,
    outputTokens: 10,
    lifetime,
  });
  const session = (id: string, turns: Turn[]): Session => ({ schema: TRACE_SCHEMA, id, turns });
  /** Runs both simulators side by side; `pings` maps a turn index to keep-alive times in minutes. */
  const sideBySide = (
    s: Session,
    assumptions: Assumptions = {},
    pings: Record<number, number[]> = {},
  ): number[] => {
    const px = prepare(s, explicit, assumptions);
    const sim = new Simulator(px);
    const plain = new Simulator(px, { fold: false });
    const live: number[] = [];
    s.turns.forEach((_, t) => {
      const cost = sim.runTurn(0);
      expect(cost).toEqual(plain.runTurn(0));
      live.push(cost.cacheAfter[0]!.liveEntries);
      for (const minute of pings[t] ?? []) {
        expect(sim.ping(0, minute * MIN)).toEqual(plain.ping(0, minute * MIN));
      }
    });
    expect(sim.ledger()).toEqual(plain.ledger());
    return live;
  };

  it('does not fold an empty block behind the system boundary under tail placement', () => {
    // The first prompt ends in an empty block right behind the system block, so its entry
    // holds exactly the tokens of the system boundary. Turns 1 and 2 add 21 blocks each: the
    // older entries fall out of the lookback window, only the boundary is read, and that read
    // refreshes the empty block's entry but not the entry of turn 1. By turn 3 the entry of
    // turn 1 has expired while the empty block's entry is still alive.
    const s = session('empty-behind-boundary', [
      at(0, 0, [block('system', 4000, 'sys'), block('user', 0, 'empty')]),
      at(1, 2, results(21, 'a')),
      at(4, 23, results(21, 'b')),
      at(7, 44, results(1, 'c')),
    ]);
    expect(sideBySide(s, { placement: 'tail' })).toEqual([2, 3, 4, 4]);
  });

  it('does not fold in a turn that ends in an empty block, where a keep-alive has two targets', () => {
    // Turn 2 appends an empty block: its entry and the entry of turn 1 hold the same tokens.
    // The keep-alive at minute 4 re-reads the older of the two and leaves the newer one to
    // expire at minute 7, so turn 3 finds three live entries, not four.
    const s = session('empty-tail', [
      at(0, 0, [block('user', 2000, 'u0')]),
      at(1, 1, [block('tool_result', 300, 'r1')]),
      at(2, 2, [block('assistant', 0, 'empty')]),
      at(8, 3, [block('tool_result', 100, 'r3')]),
    ]);
    expect(sideBySide(s, {}, { 2: [4] })).toEqual([1, 2, 3, 3]);
  });

  it('drops the count of folded entries when the entry they were folded into expires', () => {
    // Turns 1 to 3 write five-minute entries that fold into one; the first prompt was written
    // for an hour. After a long pause turn 4 repeats the prompt of turn 3 exactly, so a new
    // entry appears at the very position of the expired one and must start without company.
    const turns = [
      at(0, 0, [block('user', 2000, 'u0')], '1h'),
      at(1, 1, results(1, 'a')),
      at(2, 2, results(1, 'b')),
      at(3, 3, results(1, 'c')),
      at(21, 4, []),
    ];
    expect(sideBySide(session('expired-fold', turns))).toEqual([1, 2, 3, 4, 2]);
    // The same with a keep-alive in the pause, which is what removes the expired entry.
    expect(sideBySide(session('expired-fold-ping', turns), {}, { 3: [20] })).toEqual([
      1, 2, 3, 4, 2,
    ]);
  });

  it('leaves automatic caches and profiles without refresh alone', () => {
    const automatic = loadProfile('generic-automatic');
    const noRefresh: Profile = {
      ...explicit,
      id: 'no-refresh',
      cache: { ...explicit.cache, refreshOnRead: false },
    };
    for (const profile of [automatic, noRefresh]) {
      const s = appendOnly(40, true);
      s.turns.forEach((t) => (t.model = profile.models[0]!.id));
      const px = prepare(s, profile);
      const sim = new Simulator(px);
      const plain = new Simulator(px, { fold: false });
      for (let t = 0; t < 40; t++) expect(sim.runTurn(0)).toEqual(plain.runTurn(0));
      expect(sim.entries).toEqual(plain.entries);
    }
  });
});
