/**
 * Ledger: replays a session under a provider profile and prices every turn exactly.
 * replay() prices the session as recorded; reprice() prices a counterfactual assignment.
 */
import { cacheStep, type CacheParams, type Entry } from './cache.js';
import { addCost, scalePermille, tokenCost, type Pico } from './money.js';
import {
  buildPrefixTree,
  cumulativeTokens,
  futureUses,
  isPrefixOf,
  TraceError,
  type PrefixTree,
} from './prefix.js';
import { lifetimeTtl } from './profile.js';
import { timeline, type Timeline } from './trace.js';
import type {
  Assumptions,
  CacheSummary,
  KeepAlive,
  KeepAliveCost,
  Ledger,
  ModelPrices,
  Profile,
  Session,
  TurnCost,
  Usage,
} from './types.js';

export class InfeasibleError extends Error {
  override readonly name = 'InfeasibleError';
}

export interface PricedModel {
  readonly prices: ModelPrices;
  readonly min: number;
  readonly ratio: number;
  readonly outputMultiplier: number;
  /** Cumulative prompt tokens per prefix-tree node under this model's tokenizer ratio. */
  readonly cum: Float64Array;
}

/** Everything derived from (session, profile, assumptions) that pricing needs. */
export interface Pricing {
  readonly session: Session;
  readonly profile: Profile;
  readonly tree: PrefixTree;
  readonly times: Timeline;
  readonly params: CacheParams;
  readonly models: readonly PricedModel[];
  readonly modelIndex: ReadonlyMap<string, number>;
  /** Lifetime class id and ttl used for the cache writes of each turn. */
  readonly lifetimeId: readonly string[];
  readonly lifetimeMs: Float64Array;
  readonly tierPolicy: 'hard' | 'penalty';
  readonly penaltyPermille: number;
  readonly pingOutputTokens: number;
  readonly assumptions: readonly string[];
}

export function prepare(session: Session, profile: Profile, a: Assumptions = {}): Pricing {
  const tree = buildPrefixTree(session.turns);
  const times = timeline(session.turns);
  const placement = a.placement ?? 'anchored';
  const c = profile.cache;
  if (c.mode === 'explicit' && placement === 'anchored' && c.maxBreakpoints < 2) {
    throw new TraceError(
      `profile "${profile.id}" allows ${String(c.maxBreakpoints)} breakpoint; anchored placement needs 2 (use placement "tail")`,
    );
  }
  const params: CacheParams = {
    mode: c.mode,
    refreshOnRead: c.refreshOnRead,
    placement,
    lookback: c.lookbackBlocks,
    maxBreakpoints: c.maxBreakpoints,
    granularity: c.readGranularityTokens,
  };
  const models: PricedModel[] = profile.models.map((prices) => {
    const ratio = a.tokenizerRatio?.[prices.id] ?? 1;
    const outputMultiplier = a.outputMultiplier?.[prices.id] ?? 1;
    if (
      !(ratio > 0) ||
      !Number.isFinite(ratio) ||
      !(outputMultiplier >= 0) ||
      !Number.isFinite(outputMultiplier)
    ) {
      throw new TraceError(
        `model "${prices.id}": tokenizer ratio and output multiplier must be finite and positive`,
      );
    }
    return {
      prices,
      min: prices.minCacheableTokens ?? c.minCacheableTokens,
      ratio,
      outputMultiplier,
      cum: cumulativeTokens(tree, ratio),
    };
  });
  const modelIndex = new Map(profile.models.map((m, i) => [m.id, i]));
  const lifetimeId = session.turns.map((t) => a.lifetime ?? t.lifetime ?? c.defaultLifetime);
  const lifetimeMs = Float64Array.from(lifetimeId, (id) => lifetimeTtl(profile, id));
  const tierPolicy = a.tierPolicy ?? 'hard';
  const penaltyPermille = a.retryPenaltyPermille ?? 0;
  if (!Number.isSafeInteger(penaltyPermille) || penaltyPermille < 0) {
    throw new TraceError('retryPenaltyPermille must be a non-negative integer');
  }
  const notes = [
    `Prices and cache rules are those of profile "${profile.id}" as of ${profile.asOf}${profile.synthetic ? ' (synthetic profile)' : ''}.`,
    'Prompt and output token counts are held at their recorded values; a different model is assumed to produce the same transcript.',
  ];
  const ratios = models.filter((m) => m.ratio !== 1 || m.outputMultiplier !== 1);
  if (ratios.length > 0) {
    notes.push(
      `Per-model adjustments: ${ratios
        .map(
          (m) => `${m.prices.id} prompt x${String(m.ratio)}, output x${String(m.outputMultiplier)}`,
        )
        .join('; ')} (applied per segment, rounded to whole tokens).`,
    );
  }
  notes.push(
    tierPolicy === 'hard'
      ? 'A turn can only run on a model at or above its minimum tier.'
      : `A turn below its minimum tier pays an expected-retry surcharge of ${String(penaltyPermille / 10)}% of its cost.`,
  );
  if (c.mode === 'explicit') {
    notes.push(
      placement === 'anchored'
        ? 'Breakpoints: stable system/tools boundary, prompt tail, and the deepest live entry (so a warm prefix is always found).'
        : `Breakpoints: stable system/tools boundary and prompt tail; entries more than ${String(c.lookbackBlocks)} blocks before the tail are not found.`,
    );
  }
  if (a.lifetime !== undefined)
    notes.push(`Every cache write uses lifetime class "${a.lifetime}".`);
  const recordedPings = session.keepAlives?.length ?? 0;
  if (recordedPings > 0) {
    notes.push(
      `The trace records ${String(recordedPings)} keep-alive request(s). Replay and reprice send them as recorded; ` +
        'one that finds nothing alive on its model costs nothing. The hindsight optimum and the policies run without them.',
    );
  }
  return {
    session,
    profile,
    tree,
    times,
    params,
    models,
    modelIndex,
    lifetimeId,
    lifetimeMs,
    tierPolicy,
    penaltyPermille,
    pingOutputTokens: a.keepAliveOutputTokens ?? 1,
    assumptions: notes,
  };
}

export function modelIndexOf(px: Pricing, id: string, aliases?: Record<string, string>): number {
  const resolved = aliases?.[id] ?? id;
  const i = px.modelIndex.get(resolved);
  if (i === undefined) {
    throw new TraceError(
      `unknown model "${id}": profile "${px.profile.id}" has ${px.profile.models.map((m) => m.id).join(', ')}. ` +
        'Pass a modelAliases map (CLI: --alias from=to) to map trace model names onto the profile.',
    );
  }
  return i;
}

export interface Quote {
  read: number;
  write: number;
  fresh: number;
  outputTokens: number;
  inputCost: Pico;
  cacheWriteCost: Pico;
  cacheReadCost: Pico;
  outputCost: Pico;
  penaltyCost: Pico;
  total: Pico;
  feasible: boolean;
  entries: Entry[];
}

/** Price of running turn `t` on model `m` given that model's current entries. Pure. */
export function quoteTurn(px: Pricing, t: number, m: number, entries: readonly Entry[]): Quote {
  const turn = px.session.turns[t]!;
  const mm = px.models[m]!;
  const now = px.times.start[t]!;
  const stamp = px.profile.cache.ttlAnchor === 'end' ? px.times.end[t]! : now;
  const step = cacheStep(
    px.tree,
    mm.cum,
    mm.min,
    px.params,
    entries,
    now,
    stamp,
    px.tree.turnTail[t]!,
    px.tree.turnStable[t]!,
    px.lifetimeMs[t]!,
  );
  const writePrice = mm.prices.cacheWrite[px.lifetimeId[t]!]!;
  const outputTokens = Math.round(turn.outputTokens * mm.outputMultiplier);
  const inputCost = tokenCost(step.fresh, mm.prices.input);
  const cacheWriteCost = tokenCost(step.write, writePrice);
  const cacheReadCost = tokenCost(step.read, mm.prices.cacheRead);
  const outputCost = tokenCost(outputTokens, mm.prices.output);
  const base = addCost(addCost(inputCost, cacheWriteCost), addCost(cacheReadCost, outputCost));
  const below = turn.minTier !== undefined && mm.prices.tier < turn.minTier;
  const penaltyCost =
    below && px.tierPolicy === 'penalty' ? scalePermille(base, px.penaltyPermille) : 0;
  return {
    read: step.read,
    write: step.write,
    fresh: step.fresh,
    outputTokens,
    inputCost,
    cacheWriteCost,
    cacheReadCost,
    outputCost,
    penaltyCost,
    total: addCost(base, penaltyCost),
    feasible: !(below && px.tierPolicy === 'hard'),
    entries: step.entries,
  };
}

export interface SimulatorOptions {
  /**
   * Fold entries that can no longer change a price into the entry that makes them redundant
   * (docs/DESIGN.md, D29). On by default; the ledger is the same either way, which is what the
   * tests use the switch for.
   */
  fold?: boolean;
}

/** Mutable replay state: one entry list per model. Used by replay, reprice and online policies. */
export class Simulator {
  /** Entries tracked per model. With folding, redundant ones are counted in `folded` instead. */
  readonly entries: Entry[][];
  readonly turns: TurnCost[] = [];
  readonly keepAlives: KeepAliveCost[] = [];
  private previousModel = -1;
  /** Per model: node of a tracked entry -> number of entries folded into it. */
  private readonly folded: Map<number, number>[];
  private readonly folding: boolean;

  constructor(
    readonly px: Pricing,
    options: SimulatorOptions = {},
  ) {
    this.entries = px.models.map(() => []);
    this.folded = px.models.map(() => new Map<number, number>());
    this.folding = (options.fold ?? true) && px.params.mode === 'explicit';
  }

  /** Index of the next turn to run. */
  get cursor(): number {
    return this.turns.length;
  }

  quote(m: number): Quote {
    return quoteTurn(this.px, this.cursor, m, this.entries[m]!);
  }

  /** Tokens of model m's deepest live entry that is a prefix of `node`, at time `now`. */
  warmTokens(m: number, node: number, now: number): number {
    const mm = this.px.models[m]!;
    let best = 0;
    for (const e of this.entries[m]!) {
      if (e.exp > now && isPrefixOf(this.px.tree, e.node, node) && mm.cum[e.node]! > best) {
        best = mm.cum[e.node]!;
      }
    }
    return best;
  }

  /**
   * When model m's deepest live entry that is a prefix of `node` expires if nothing reads it
   * again; `now` when it has none.
   */
  warmUntil(m: number, node: number, now: number): number {
    const mm = this.px.models[m]!;
    let best = 0;
    let until = now;
    for (const e of this.entries[m]!) {
      if (e.exp <= now || !isPrefixOf(this.px.tree, e.node, node)) continue;
      const tok = mm.cum[e.node]!;
      if (tok > best || (tok === best && e.exp > until)) {
        best = tok;
        until = e.exp;
      }
    }
    return until;
  }

  private summary(node: number, now: number): CacheSummary[] {
    const out: CacheSummary[] = [];
    this.px.models.forEach((mm, m) => {
      let live = 0;
      let warm = 0;
      let warmExp = 0;
      let maxExp = 0;
      const folded = this.folded[m]!;
      for (const e of this.entries[m]!) {
        if (e.exp <= now) continue;
        live += 1 + (folded.size > 0 ? (folded.get(e.node) ?? 0) : 0);
        if (e.exp > maxExp) maxExp = e.exp;
        const tok = mm.cum[e.node]!;
        if (
          isPrefixOf(this.px.tree, e.node, node) &&
          (tok > warm || (tok === warm && e.exp > warmExp))
        ) {
          warm = tok;
          warmExp = e.exp;
        }
      }
      if (live > 0) {
        out.push({
          model: mm.prices.id,
          liveEntries: live,
          warmTokens: warm,
          expiresAtMs: warm > 0 ? warmExp : maxExp,
        });
      }
    });
    return out;
  }

  /** Drops the fold counts of model m's entries that have expired by `now`. */
  private forget(m: number, now: number): void {
    const folded = this.folded[m]!;
    if (folded.size === 0) return;
    for (const e of this.entries[m]!) {
      if (e.exp <= now) folded.delete(e.node);
    }
  }

  /**
   * Folds into the entry at the tail of turn `t` every entry of model m that it makes
   * redundant: a prefix of it with fewer tokens, the same expiry and lifetime class, on the
   * same prompts from turn t on, and not on the stable boundary. From then on such an entry is
   * read and refreshed exactly when the tail entry is, so it can never change a price or an
   * expiry again; it is only counted. Without this, a session that only appends keeps one
   * entry per turn alive and replay is quadratic in the number of turns.
   */
  private fold(m: number, t: number): void {
    const list = this.entries[m]!;
    if (list.length < 2) return;
    const { tree, params } = this.px;
    const cum = this.px.models[m]!.cum;
    const tail = tree.turnTail[t]!;
    const total = cum[tail]!;
    let top: Entry | undefined;
    for (const e of list) {
      if (e.node === tail) top = e;
      // Another entry with the same token count on this prompt: a keep-alive could pick
      // either, so nothing is folded this turn.
      else if (cum[e.node] === total && isPrefixOf(tree, e.node, tail)) return;
    }
    if (top === undefined) return;
    const uses = futureUses(tree, tail, t - 1);
    const folded = this.folded[m]!;
    const kept: Entry[] = [];
    let gained = 0;
    for (const x of list) {
      if (
        x !== top &&
        x.exp === top.exp &&
        x.ttl === top.ttl &&
        tree.lead[x.node] !== 1 &&
        isPrefixOf(tree, x.node, tail) &&
        // Under tail placement a read of the stable boundary alone refreshes what has no
        // more tokens than it, so such an entry does not always move with the tail entry.
        (params.placement !== 'tail' || cum[x.node]! > cum[tree.stableAnc[x.node]!]!) &&
        futureUses(tree, x.node, t - 1) === uses
      ) {
        gained += 1 + (folded.get(x.node) ?? 0);
        folded.delete(x.node);
      } else {
        kept.push(x);
      }
    }
    if (gained === 0) return;
    folded.set(tail, (folded.get(tail) ?? 0) + gained);
    this.entries[m] = kept;
  }

  runTurn(m: number): TurnCost {
    const t = this.cursor;
    const px = this.px;
    if (t >= px.session.turns.length) throw new RangeError('no turns left');
    const q = this.quote(m);
    const mm = px.models[m]!;
    if (!q.feasible) {
      throw new InfeasibleError(
        `turn ${String(t)} needs tier ${String(px.session.turns[t]!.minTier)} but "${mm.prices.id}" is tier ${String(mm.prices.tier)}`,
      );
    }
    this.forget(m, px.times.start[t]!);
    this.entries[m] = q.entries;
    if (this.folding) this.fold(m, t);
    const tail = px.tree.turnTail[t]!;
    const cost: TurnCost = {
      index: t,
      model: mm.prices.id,
      atMs: px.times.start[t]!,
      promptTokens: mm.cum[tail]!,
      freshTokens: q.fresh,
      cacheWriteTokens: q.write,
      cacheReadTokens: q.read,
      outputTokens: q.outputTokens,
      lifetime: px.lifetimeId[t]!,
      inputCost: q.inputCost,
      cacheWriteCost: q.cacheWriteCost,
      cacheReadCost: q.cacheReadCost,
      outputCost: q.outputCost,
      penaltyCost: q.penaltyCost,
      total: q.total,
      switched: this.previousModel >= 0 && this.previousModel !== m,
      cacheAfter: this.summary(tail, px.times.start[t]!),
    };
    this.previousModel = m;
    this.turns.push(cost);
    return cost;
  }

  /**
   * Keep-alive: a minimal request that re-reads model m's deepest live prefix of the last
   * prompt. It bills that prefix at the cache-read price plus a few output tokens and restarts
   * the lifetime of what it read. When nothing is alive it is a no-op and costs nothing.
   */
  ping(m: number, atMs: number): KeepAliveCost {
    const t = this.cursor - 1;
    if (t < 0) throw new RangeError('a keep-alive needs a preceding turn');
    const px = this.px;
    const mm = px.models[m]!;
    const tail = px.tree.turnTail[t]!;
    let target = 0;
    for (const e of this.entries[m]!) {
      if (e.exp <= atMs) continue;
      let node = e.node;
      if (px.params.mode === 'automatic') {
        while (!isPrefixOf(px.tree, node, tail)) node = px.tree.parent[node]!;
      } else if (!isPrefixOf(px.tree, node, tail)) {
        continue;
      }
      if (mm.cum[node]! > mm.cum[target]!) target = node;
    }
    const ka: KeepAliveCost = {
      afterTurn: t,
      model: mm.prices.id,
      atMs,
      cacheReadTokens: 0,
      outputTokens: 0,
      total: 0,
      expiresAtMs: atMs,
    };
    if (target !== 0) {
      const params: CacheParams = { ...px.params, placement: 'anchored' };
      const step = cacheStep(
        px.tree,
        mm.cum,
        mm.min,
        params,
        this.entries[m]!,
        atMs,
        atMs,
        target,
        0,
        px.lifetimeMs[t]!,
      );
      this.forget(m, atMs);
      this.entries[m] = step.entries;
      for (const e of step.entries) {
        if (e.exp > ka.expiresAtMs && isPrefixOf(px.tree, target, e.node)) ka.expiresAtMs = e.exp;
      }
      ka.cacheReadTokens = step.read;
      ka.outputTokens = px.pingOutputTokens;
      ka.total = addCost(
        addCost(
          tokenCost(step.read, mm.prices.cacheRead),
          tokenCost(step.fresh + step.write, mm.prices.input),
        ),
        tokenCost(px.pingOutputTokens, mm.prices.output),
      );
    }
    this.keepAlives.push(ka);
    return ka;
  }

  ledger(extraWarnings: readonly string[] = []): Ledger {
    const totals = {
      input: 0,
      cacheWrite: 0,
      cacheRead: 0,
      output: 0,
      penalty: 0,
      keepAlive: 0,
      total: 0,
    };
    let switches = 0;
    for (const c of this.turns) {
      totals.input = addCost(totals.input, c.inputCost);
      totals.cacheWrite = addCost(totals.cacheWrite, c.cacheWriteCost);
      totals.cacheRead = addCost(totals.cacheRead, c.cacheReadCost);
      totals.output = addCost(totals.output, c.outputCost);
      totals.penalty = addCost(totals.penalty, c.penaltyCost);
      totals.total = addCost(totals.total, c.total);
      if (c.switched) switches++;
    }
    for (const k of this.keepAlives) {
      totals.keepAlive = addCost(totals.keepAlive, k.total);
      totals.total = addCost(totals.total, k.total);
    }
    return {
      session: this.px.session.id,
      profile: this.px.profile.id,
      profileAsOf: this.px.profile.asOf,
      turns: this.turns,
      keepAlives: this.keepAlives,
      totals,
      switches,
      assumptions: [...this.px.assumptions],
      warnings: [...this.px.times.warnings, ...extraWarnings],
    };
  }
}

function runAssignment(
  px: Pricing,
  models: readonly number[],
  keepAlives: readonly KeepAlive[],
  aliases?: Record<string, string>,
): Ledger {
  const n = px.session.turns.length;
  if (models.length !== n) {
    throw new TraceError(`assignment has ${String(models.length)} models for ${String(n)} turns`);
  }
  const pings = [...keepAlives].sort((x, y) => x.afterTurn - y.afterTurn || x.atMs - y.atMs);
  const warnings: string[] = [];
  const sim = new Simulator(px);
  let p = 0;
  for (let t = 0; t < n; t++) {
    sim.runTurn(models[t]!);
    while (p < pings.length && pings[p]!.afterTurn <= t) {
      const k = pings[p++]!;
      const lo = px.times.start[t]!;
      const hi = t + 1 < n ? px.times.start[t + 1]! : Infinity;
      if (k.afterTurn < t || k.atMs < lo || k.atMs > hi) {
        warnings.push(
          `keep-alive after turn ${String(k.afterTurn)} at ${String(k.atMs)} ms is outside its gap; ignored`,
        );
        continue;
      }
      sim.ping(modelIndexOf(px, k.model, aliases), k.atMs);
    }
  }
  return sim.ledger(warnings);
}

/** The keep-alives of a run: the ones the trace records, then the ones the caller adds. */
function pingsOf(session: Session, assumptions: Assumptions): KeepAlive[] {
  return [...(session.keepAlives ?? []), ...(assumptions.keepAlives ?? [])];
}

/** Prices a session exactly as it was recorded, keep-alive requests included. */
export function replay(session: Session, profile: Profile, assumptions: Assumptions = {}): Ledger {
  const px = prepare(session, profile, assumptions);
  const models = session.turns.map((t) => modelIndexOf(px, t.model, assumptions.modelAliases));
  return runAssignment(px, models, pingsOf(session, assumptions), assumptions.modelAliases);
}

/**
 * Prices an assignment without the keep-alives the trace records. This is what the scheduler
 * and the policies assume, since they decide models and no pings.
 */
export function repriceWithoutRecordedPings(
  session: Session,
  assignment: readonly string[],
  profile: Profile,
  assumptions: Assumptions = {},
): Ledger {
  const px = prepare(session, profile, assumptions);
  const models = assignment.map((id) => modelIndexOf(px, id, assumptions.modelAliases));
  return runAssignment(px, models, assumptions.keepAlives ?? [], assumptions.modelAliases);
}

/**
 * Prices a session under a different model per turn and the given assumptions. Keep-alives
 * the trace records are sent as recorded, to the model they were sent to.
 */
export function reprice(
  session: Session,
  assignment: readonly string[],
  profile: Profile,
  assumptions: Assumptions = {},
): Ledger {
  const px = prepare(session, profile, assumptions);
  const models = assignment.map((id) => modelIndexOf(px, id, assumptions.modelAliases));
  return runAssignment(px, models, pingsOf(session, assumptions), assumptions.modelAliases);
}

export interface ReconcileRow {
  index: number;
  model: string;
  expected: Usage;
  reported: Usage | undefined;
  /** reported minus expected, per field; all zero when they agree. */
  delta: Usage | undefined;
  match: boolean;
}

export interface Reconciliation {
  ledger: Ledger;
  rows: ReconcileRow[];
  compared: number;
  matched: number;
  missing: number;
}

/** Replays a session and compares the usage it predicts with the usage the provider reported. */
export function reconcile(
  session: Session,
  profile: Profile,
  assumptions: Assumptions = {},
): Reconciliation {
  const ledger = replay(session, profile, assumptions);
  let compared = 0;
  let matched = 0;
  let missing = 0;
  const rows = ledger.turns.map((c, i): ReconcileRow => {
    const expected: Usage = {
      inputTokens: c.freshTokens,
      cacheWriteTokens: c.cacheWriteTokens,
      cacheReadTokens: c.cacheReadTokens,
      outputTokens: c.outputTokens,
    };
    const reported = session.turns[i]!.usage;
    if (!reported) {
      missing++;
      return {
        index: i,
        model: c.model,
        expected,
        reported: undefined,
        delta: undefined,
        match: false,
      };
    }
    const delta: Usage = {
      inputTokens: reported.inputTokens - expected.inputTokens,
      cacheWriteTokens: reported.cacheWriteTokens - expected.cacheWriteTokens,
      cacheReadTokens: reported.cacheReadTokens - expected.cacheReadTokens,
      outputTokens: reported.outputTokens - expected.outputTokens,
    };
    const match =
      delta.inputTokens === 0 &&
      delta.cacheWriteTokens === 0 &&
      delta.cacheReadTokens === 0 &&
      delta.outputTokens === 0;
    compared++;
    if (match) matched++;
    return { index: i, model: c.model, expected, reported, delta, match };
  });
  return { ledger, rows, compared, matched, missing };
}
