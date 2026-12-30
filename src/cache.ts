/**
 * Prompt-cache state machine.
 *
 * The state of one model's cache is a list of entries (prefix node, expiry, lifetime). One
 * request reads the deepest live entry that is a prefix of its prompt, writes what is left, and
 * leaves entries behind. The rules are parameters of the provider profile; see docs/DESIGN.md
 * for the full statement and for why reads refresh every entry contained in the prefix read.
 */
import { commonPrefix, futureUses, isPrefixOf, type PrefixTree } from './prefix.js';

export interface Entry {
  readonly node: number;
  readonly exp: number;
  readonly ttl: number;
}

export interface CacheParams {
  mode: 'explicit' | 'automatic';
  refreshOnRead: boolean;
  placement: 'anchored' | 'tail';
  lookback: number;
  maxBreakpoints: number;
  granularity: number;
}

export interface StepResult {
  /** Tokens billed at the cache-read price. */
  read: number;
  /** Tokens billed at the cache-write price. */
  write: number;
  /** Tokens billed at the full input price. */
  fresh: number;
  /** Entries of this model after the request, expired ones removed. */
  entries: Entry[];
}

/**
 * Applies one request to one model's entries.
 *
 * @param cum     cumulative tokens per node under this model's tokenizer ratio
 * @param min     minimum cacheable prefix length for this model
 * @param now     time of the lookup; entries with exp <= now are gone
 * @param stamp   time lifetimes are counted from for entries this request sets
 * @param tail    last node of the prompt
 * @param stable  end of the leading system/tools run, 0 if none
 * @param ttl     lifetime of entries this request writes
 */
export function cacheStep(
  tree: PrefixTree,
  cum: Float64Array,
  min: number,
  p: CacheParams,
  entries: readonly Entry[],
  now: number,
  stamp: number,
  tail: number,
  stable: number,
  ttl: number,
): StepResult {
  const total = cum[tail]!;
  const fresh = stamp + ttl;
  const out: Entry[] = [];

  if (p.mode === 'automatic') {
    let deepest = 0;
    for (const e of entries) {
      if (e.exp <= now) continue;
      const tok = cum[commonPrefix(tree, e.node, tail)]!;
      if (tok > deepest) deepest = tok;
    }
    let read = 0;
    if (deepest > 0 && deepest >= min) {
      read = min + Math.floor((deepest - min) / p.granularity) * p.granularity;
    }
    const touches = p.refreshOnRead || total > deepest;
    const cacheable = total > 0 && total >= min;
    for (const e of entries) {
      if (e.exp <= now) continue;
      // The new whole-prompt entry covers every entry that is a prefix of it.
      if (touches && cacheable && e.exp <= fresh && e.ttl <= ttl && isPrefixOf(tree, e.node, tail))
        continue;
      out.push(e);
    }
    if (touches && cacheable) out.push({ node: tail, exp: fresh, ttl });
    return { read, write: 0, fresh: total - read, entries: out };
  }

  const stableIsBreakpoint =
    stable !== 0 && stable !== tail && p.maxBreakpoints >= (p.placement === 'anchored' ? 3 : 2);
  let hit = 0;
  for (const e of entries) {
    if (e.exp <= now || !isPrefixOf(tree, e.node, tail)) continue;
    if (
      p.placement === 'tail' &&
      tree.depth[tail]! - tree.depth[e.node]! >= p.lookback &&
      !(stableIsBreakpoint && e.node === stable)
    ) {
      continue;
    }
    const tok = cum[e.node]!;
    if (tok > hit) hit = tok;
  }
  const cacheable = total > 0 && total >= min;
  const setTail = cacheable && (p.refreshOnRead || total > hit);
  const setStable =
    cacheable &&
    stableIsBreakpoint &&
    cum[stable]! >= min &&
    (p.refreshOnRead || cum[stable]! > hit);
  let tailLive = false;
  let stableLive = false;
  for (const e of entries) {
    if (e.exp <= now) continue;
    if (e.node === tail) tailLive = true;
    if (e.node === stable) stableLive = true;
    if (p.refreshOnRead && hit > 0 && cum[e.node]! <= hit && isPrefixOf(tree, e.node, tail)) {
      // A read refreshes every entry contained in the prefix that was read. The entry keeps
      // its own lifetime class: a refresh never upgrades a short entry to a long one.
      out.push({ node: e.node, exp: Math.max(e.exp, stamp + e.ttl), ttl: e.ttl });
    } else {
      out.push(e);
    }
  }
  // Breakpoints the request placed hold an entry afterwards. A live entry at a breakpoint is
  // necessarily part of the prefix read, so it was refreshed above rather than rewritten.
  if (setTail && !tailLive) out.push({ node: tail, exp: fresh, ttl });
  if (setStable && !stableLive) out.push({ node: stable, exp: fresh, ttl });
  const write = cacheable ? total - hit : 0;
  return { read: hit, write, fresh: total - hit - write, entries: out };
}

/**
 * True when a deeper entry `y` makes the shallower entry `x` irrelevant for every later turn:
 * whenever a later prompt contains x it also contains y, y lives at least as long, and y can be
 * found whenever x can. `usesX`/`usesY` are futureUses() of the two nodes.
 */
function shadows(
  tree: PrefixTree,
  p: CacheParams,
  x: Entry,
  y: Entry,
  usesX: number,
  usesY: number,
): boolean {
  if (y.exp < x.exp || y.ttl < x.ttl || !isPrefixOf(tree, x.node, y.node)) return false;
  if (p.mode === 'automatic') return true;
  // Under tail placement an entry on the stable boundary is found without the lookback
  // window, so a deeper entry outside the window does not replace it.
  if (p.placement === 'tail' && tree.lead[x.node] === 1) return false;
  return usesX === usesY;
}

/**
 * Reduces one model's entries to the part that can still change the price of a later turn.
 * `t` is the index of the turn just priced and `nextStart` the start time of turn t + 1.
 * The reduction is exact: it never changes what any later turn costs.
 *
 * Expired entries and entries that no later prompt contains are always dropped. With
 * `shadowing`, an entry shadowed by a deeper one is dropped as well; in explicit mode that is
 * only exact when every write of the run uses the same lifetime class, so the caller decides.
 */
export function canonicalize(
  tree: PrefixTree,
  p: CacheParams,
  entries: readonly Entry[],
  nextStart: number,
  t: number,
  shadowing: boolean,
): Entry[] {
  const kept: Entry[] = [];
  const uses: number[] = [];
  for (const e of entries) {
    if (e.exp <= nextStart) continue;
    let node = e.node;
    let u = futureUses(tree, node, t);
    if (p.mode === 'automatic') {
      // An entry off every future prompt still serves the part of it that is on one.
      while (node !== 0 && u === 0) {
        node = tree.parent[node]!;
        u = node === 0 ? 0 : futureUses(tree, node, t);
      }
    }
    if (node === 0 || u === 0) continue;
    kept.push(node === e.node ? e : { node, exp: e.exp, ttl: e.ttl });
    uses.push(u);
  }
  const shadow = shadowing || p.mode === 'automatic';
  const out: Entry[] = [];
  for (let i = 0; i < kept.length; i++) {
    const x = kept[i]!;
    let redundant = false;
    for (let j = 0; j < kept.length && !redundant; j++) {
      if (i === j) continue;
      const y = kept[j]!;
      if (y.node === x.node) {
        redundant = y.exp >= x.exp && y.ttl >= x.ttl && (y.exp > x.exp || y.ttl > x.ttl || j < i);
      } else if (shadow) {
        redundant = shadows(tree, p, x, y, uses[i]!, uses[j]!);
      }
    }
    if (!redundant) out.push(x);
  }
  out.sort((a, b) => a.node - b.node || a.exp - b.exp || a.ttl - b.ttl);
  return out;
}

/**
 * True when entry list `a` is at least as useful as `b` for every later turn. Only meaningful
 * for canonical lists of the same turn, and only sound under the conditions stated in
 * docs/DESIGN.md (reads refresh, one lifetime class per run).
 */
export function covers(
  tree: PrefixTree,
  p: CacheParams,
  a: readonly Entry[],
  b: readonly Entry[],
  t: number,
): boolean {
  for (const x of b) {
    let ok = false;
    for (const y of a) {
      if (y.exp < x.exp || y.ttl < x.ttl) continue;
      if (
        y.node === x.node ||
        shadows(tree, p, x, y, futureUses(tree, x.node, t), futureUses(tree, y.node, t))
      ) {
        ok = true;
        break;
      }
    }
    if (!ok) return false;
  }
  return true;
}
