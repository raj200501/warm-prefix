/**
 * Hindsight optimum: the cheapest assignment of models to turns, given the whole session.
 *
 * An exact dynamic program over turns. The state after a turn is the cache: for every model,
 * the prefixes it holds and when each expires. Two reductions keep the state space small
 * without giving up exactness (docs/DESIGN.md, section 6):
 *
 *  - canonical states: entries that cannot change the price of any later turn are removed, so
 *    histories that differ only in irrelevant entries collapse into one state;
 *  - dominance: a state that costs no less than another and whose cache is no warmer for any
 *    model can never win, and is dropped.
 */
import { canonicalize, covers, type Entry } from './cache.js';
import {
  InfeasibleError,
  modelIndexOf,
  prepare,
  quoteTurn,
  repriceWithoutRecordedPings,
  type Pricing,
} from './ledger.js';
import { addCost, type Pico } from './money.js';
import { TraceError } from './prefix.js';
import type { Assumptions, Ledger, Profile, Session } from './types.js';

export interface Constraints extends Assumptions {
  /** Models the schedule may use. Default: every model of the profile. */
  models?: string[];
  /**
   * Keep at most this many states per turn (the cheapest ones). Default: no limit, which is
   * exact. With a limit the search is a bounded-width approximation: it still returns a
   * feasible schedule and its exact cost, but `stats.exact` is false when states were cut.
   */
  maxStates?: number;
}

export interface ScheduleStats {
  turns: number;
  models: number;
  /** (state, model) pairs priced. */
  transitions: number;
  /** States kept after a turn, summed over turns and at the largest turn. */
  statesKept: number;
  peakStates: number;
  /** States removed because another state dominated them. */
  dominated: number;
  /** Whether shadowed entries were removed from states (needs one lifetime class per run). */
  shadowing: boolean;
  /** Whether dominated states were removed (needs reads to refresh entries). */
  dominance: boolean;
  /** False when `maxStates` cut states off: the schedule is then feasible but not proven optimal. */
  exact: boolean;
  /** States dropped by `maxStates`. */
  truncated: number;
}

/** Cheapest survivors a state is compared with when looking for one that dominates it. */
const DOMINATORS = 256;

export interface OptimalSchedule {
  /** Model id per turn. */
  assignment: string[];
  total: Pico;
  /** The ledger of that assignment, priced by the same code as replay. */
  ledger: Ledger;
  stats: ScheduleStats;
}

function allowedModels(px: Pricing, c: Constraints): number[] {
  const ids = c.models ?? px.profile.models.map((m) => m.id);
  const set = new Set(ids.map((id) => modelIndexOf(px, id, c.modelAliases)));
  if (set.size === 0) throw new TraceError('constraints.models must name at least one model');
  return [...set].sort((a, b) => a - b);
}

function belowTier(px: Pricing, t: number, m: number): boolean {
  const need = px.session.turns[t]!.minTier;
  return need !== undefined && px.models[m]!.prices.tier < need;
}

function infeasible(px: Pricing, t: number): InfeasibleError {
  return new InfeasibleError(
    `turn ${String(t)} needs tier ${String(px.session.turns[t]!.minTier)} and no allowed model has it; ` +
      'allow a higher-tier model or use tierPolicy "penalty"',
  );
}

/**
 * Computes the cheapest feasible schedule in hindsight.
 *
 * Every write of the run uses the lifetime class given by `constraints.lifetime`, the per-turn
 * `lifetime` of the trace, or the profile default. Keep-alive pings are not part of the search.
 */
export function optimalSchedule(
  session: Session,
  profile: Profile,
  constraints: Constraints = {},
): OptimalSchedule {
  if (constraints.keepAlives !== undefined && constraints.keepAlives.length > 0) {
    throw new TraceError(
      'optimalSchedule does not search over keep-alives; price them with reprice',
    );
  }
  const px = prepare(session, profile, constraints);
  const n = session.turns.length;
  const allowed = allowedModels(px, constraints);
  const modelCount = px.models.length;
  const uniform = px.lifetimeMs.every((v) => v === px.lifetimeMs[0]);
  const shadowing = uniform;
  const dominance = px.params.refreshOnRead && (uniform || px.params.mode === 'automatic');
  const hard = px.tierPolicy === 'hard';
  const maxStates = constraints.maxStates ?? Infinity;
  if (!(maxStates >= 1)) throw new TraceError('constraints.maxStates must be at least 1');

  // One layer per turn. A state is a cost plus one canonical entry list per model; canonical
  // lists are interned per layer, so equal lists are the same object and compare by identity.
  let cost: number[] = [0];
  let lists: Entry[][][] = [px.models.map(() => [])];
  const backPrev: Int32Array[] = [];
  const backModel: Uint8Array[] = [];
  const stats: ScheduleStats = {
    turns: n,
    models: allowed.length,
    transitions: 0,
    statesKept: 0,
    peakStates: 0,
    dominated: 0,
    shadowing,
    dominance,
    exact: true,
    truncated: 0,
  };

  for (let t = 0; t < n; t++) {
    const nextStart = t + 1 < n ? px.times.start[t + 1]! : Infinity;
    const memo: Map<readonly Entry[], Entry[]>[] = px.models.map(() => new Map());
    const interned: Map<string, Entry[]>[] = px.models.map(() => new Map());
    const listId = new Map<Entry[], number>();
    const latest = new Map<Entry[], number>();
    const canon = (m: number, raw: readonly Entry[]): Entry[] => {
      const seen = memo[m]!.get(raw);
      if (seen) return seen;
      const list = canonicalize(px.tree, px.params, raw, nextStart, t, shadowing);
      let key = '';
      for (const e of list) key += `${String(e.node)}:${String(e.exp)}:${String(e.ttl)};`;
      let shared = interned[m]!.get(key);
      if (!shared) {
        shared = list;
        interned[m]!.set(key, shared);
        listId.set(shared, listId.size);
        let last = 0;
        for (const e of list) if (e.exp > last) last = e.exp;
        latest.set(shared, last);
      }
      memo[m]!.set(raw, shared);
      return shared;
    };

    const nextCost: number[] = [];
    const nextLists: Entry[][][] = [];
    const nextPrev: number[] = [];
    const nextModel: number[] = [];
    const byKey = new Map<string, number>();
    for (let s = 0; s < cost.length; s++) {
      const from = lists[s]!;
      for (const m of allowed) {
        if (hard && belowTier(px, t, m)) continue;
        const q = quoteTurn(px, t, m, from[m]!);
        stats.transitions++;
        const total = addCost(cost[s]!, q.total);
        const to: Entry[][] = new Array<Entry[]>(modelCount);
        let key = '';
        for (let i = 0; i < modelCount; i++) {
          const list = canon(i, i === m ? q.entries : from[i]!);
          to[i] = list;
          key += `${String(listId.get(list))},`;
        }
        const at = byKey.get(key);
        if (at === undefined) {
          byKey.set(key, nextCost.length);
          nextCost.push(total);
          nextLists.push(to);
          nextPrev.push(s);
          nextModel.push(m);
        } else if (total < nextCost[at]!) {
          nextCost[at] = total;
          nextPrev[at] = s;
          nextModel[at] = m;
        }
      }
    }
    if (nextCost.length === 0) throw infeasible(px, t);

    let keep: number[] = nextCost.map((_, i) => i);
    if ((dominance || keep.length > maxStates) && keep.length > 1) {
      keep.sort((a, b) => nextCost[a]! - nextCost[b]! || a - b);
    }
    if (keep.length > maxStates) {
      // Bounded width: keep the cheapest states. From here on the result is an upper bound.
      stats.truncated += keep.length - maxStates;
      stats.exact = false;
      keep.length = maxStates;
    }
    if (dominance && keep.length > 1) {
      const survivors: number[] = [];
      for (const i of keep) {
        const mine = nextLists[i]!;
        let beaten = false;
        // Dropping fewer states is always safe, so only the cheapest survivors are tried:
        // they are the likely dominators and the pass stays linear in the number of states.
        const tries = Math.min(survivors.length, DOMINATORS);
        for (let k = 0; k < tries && !beaten; k++) {
          const theirs = nextLists[survivors[k]!]!;
          let all = true;
          for (let m = 0; m < modelCount && all; m++) {
            const a = theirs[m]!;
            const b = mine[m]!;
            // A list whose longest-lived entry dies sooner cannot cover the other one.
            all =
              a === b || (latest.get(a)! >= latest.get(b)! && covers(px.tree, px.params, a, b, t));
          }
          beaten = all;
        }
        if (beaten) stats.dominated++;
        else survivors.push(i);
      }
      keep = survivors;
    }
    cost = keep.map((i) => nextCost[i]!);
    lists = keep.map((i) => nextLists[i]!);
    backPrev.push(Int32Array.from(keep, (i) => nextPrev[i]!));
    backModel.push(Uint8Array.from(keep, (i) => nextModel[i]!));
    stats.statesKept += keep.length;
    if (keep.length > stats.peakStates) stats.peakStates = keep.length;
  }

  // After the last turn nothing can matter any more, so every history has collapsed into the
  // state with the lowest cost. Walk the back-pointers to recover the assignment.
  let best = 0;
  for (let i = 1; i < cost.length; i++) if (cost[i]! < cost[best]!) best = i;
  const assignment = new Array<string>(n);
  let at = best;
  for (let t = n - 1; t >= 0; t--) {
    assignment[t] = px.models[backModel[t]![at]!]!.prices.id;
    at = backPrev[t]![at]!;
  }
  const total = cost[best]!;
  const ledger = repriceWithoutRecordedPings(session, assignment, profile, constraints);
  if (ledger.totals.total !== total) {
    throw new Error(
      `internal error: schedule total ${String(total)} differs from its ledger ${String(ledger.totals.total)}`,
    );
  }
  return { assignment, total, ledger, stats };
}

export interface BruteForceResult {
  assignment: string[];
  total: Pico;
  /** Complete assignments priced. */
  evaluated: number;
}

/**
 * Enumerates every feasible assignment and prices each with the unreduced cache state. Only
 * for small instances: it exists to check optimalSchedule, and refuses more than `limit`
 * assignments.
 */
export function bruteForceSchedule(
  session: Session,
  profile: Profile,
  constraints: Constraints = {},
  limit = 2_000_000,
): BruteForceResult {
  const px = prepare(session, profile, constraints);
  const n = session.turns.length;
  const allowed = allowedModels(px, constraints);
  if (allowed.length ** n > limit) {
    throw new RangeError(
      `${String(allowed.length)}^${String(n)} assignments exceed the brute-force limit of ${String(limit)}`,
    );
  }
  const hard = px.tierPolicy === 'hard';
  const current = new Array<number>(n);
  let bestTotal = Infinity;
  let bestAssignment: number[] = [];
  let evaluated = 0;
  const visit = (t: number, lists: readonly (readonly Entry[])[], sum: number): void => {
    if (t === n) {
      evaluated++;
      if (sum < bestTotal) {
        bestTotal = sum;
        bestAssignment = current.slice();
      }
      return;
    }
    for (const m of allowed) {
      if (hard && belowTier(px, t, m)) continue;
      const q = quoteTurn(px, t, m, lists[m]!);
      current[t] = m;
      const next = lists.slice();
      next[m] = q.entries;
      visit(t + 1, next, addCost(sum, q.total));
    }
  };
  visit(
    0,
    px.models.map(() => []),
    0,
  );
  if (evaluated === 0) {
    for (let t = 0; t < n; t++) {
      if (allowed.every((m) => belowTier(px, t, m))) throw infeasible(px, t);
    }
  }
  return {
    assignment: bestAssignment.map((m) => px.models[m]!.prices.id),
    total: bestTotal,
    evaluated,
  };
}
