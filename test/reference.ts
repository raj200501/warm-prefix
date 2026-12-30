/**
 * Reference simulator used only by tests.
 *
 * It implements the cache rules of docs/DESIGN.md directly on arrays of segment hashes, with
 * no prefix tree, no interning and no pruning, so that it shares no code with src/cache.ts.
 * It is quadratic in the prompt length and only suitable for small traces.
 */
import { expandPrompts, timeline } from '../src/trace.js';
import type { Assumptions, Profile, Segment, Session } from '../src/types.js';

interface RefEntry {
  hashes: string[];
  exp: number;
  ttl: number;
}

export interface RefRow {
  read: number;
  write: number;
  fresh: number;
  cost: number;
}

function isPrefix(a: readonly string[], b: readonly string[]): boolean {
  if (a.length > b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function commonLength(a: readonly string[], b: readonly string[]): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

export function referenceReplay(
  session: Session,
  models: readonly string[],
  profile: Profile,
  a: Assumptions = {},
): RefRow[] {
  const c = profile.cache;
  const placement = a.placement ?? 'anchored';
  const prompts = expandPrompts(session.turns);
  const times = timeline(session.turns);
  const state = new Map<string, RefEntry[]>();
  const rows: RefRow[] = [];

  session.turns.forEach((turn, t) => {
    const id = models[t]!;
    const model = profile.models.find((m) => m.id === id)!;
    const ratio = a.tokenizerRatio?.[id] ?? 1;
    const min = model.minCacheableTokens ?? c.minCacheableTokens;
    const prompt: Segment[] = prompts[t]!;
    const hashes = prompt.map((s) => `${s.kind}:${s.hash}`);
    const tokensUpTo = (len: number): number => {
      let sum = 0;
      for (let i = 0; i < len; i++)
        sum += ratio === 1 ? prompt[i]!.tokens : Math.round(prompt[i]!.tokens * ratio);
      return sum;
    };
    const total = tokensUpTo(prompt.length);
    const now = times.start[t]!;
    const stamp = c.ttlAnchor === 'end' ? times.end[t]! : now;
    const lifetimeId = a.lifetime ?? turn.lifetime ?? c.defaultLifetime;
    const ttl = c.lifetimes.find((l) => l.id === lifetimeId)!.ttlMs;
    const live = (state.get(id) ?? []).filter((e) => e.exp > now);
    const cacheable = total > 0 && total >= min;
    let read = 0;
    let write = 0;

    if (c.mode === 'automatic') {
      let deepest = 0;
      for (const e of live) deepest = Math.max(deepest, tokensUpTo(commonLength(e.hashes, hashes)));
      if (deepest > 0 && deepest >= min) {
        read =
          min + Math.floor((deepest - min) / c.readGranularityTokens) * c.readGranularityTokens;
      }
      const touches = c.refreshOnRead || total > deepest;
      let next = live;
      if (touches && cacheable) {
        next = live.filter(
          (e) => !(isPrefix(e.hashes, hashes) && e.exp <= stamp + ttl && e.ttl <= ttl),
        );
        next.push({ hashes, exp: stamp + ttl, ttl });
      }
      state.set(id, next);
    } else {
      let stableLen = 0;
      while (
        stableLen < prompt.length &&
        (prompt[stableLen]!.kind === 'system' || prompt[stableLen]!.kind === 'tools')
      ) {
        stableLen++;
      }
      const stableIsBreakpoint =
        stableLen > 0 &&
        stableLen !== prompt.length &&
        c.maxBreakpoints >= (placement === 'anchored' ? 3 : 2);
      let hit = 0;
      for (const e of live) {
        if (!isPrefix(e.hashes, hashes)) continue;
        const reachable =
          placement === 'anchored' ||
          prompt.length - e.hashes.length < c.lookbackBlocks ||
          (stableIsBreakpoint && e.hashes.length === stableLen);
        if (reachable) hit = Math.max(hit, tokensUpTo(e.hashes.length));
      }
      if (c.refreshOnRead && hit > 0) {
        for (const e of live) {
          if (isPrefix(e.hashes, hashes) && tokensUpTo(e.hashes.length) <= hit) {
            e.exp = Math.max(e.exp, stamp + e.ttl);
          }
        }
      }
      const has = (len: number): boolean =>
        live.some((e) => e.hashes.length === len && isPrefix(e.hashes, hashes));
      if (cacheable && (c.refreshOnRead || total > hit) && !has(prompt.length)) {
        live.push({ hashes, exp: stamp + ttl, ttl });
      }
      if (
        cacheable &&
        stableIsBreakpoint &&
        tokensUpTo(stableLen) >= min &&
        (c.refreshOnRead || tokensUpTo(stableLen) > hit) &&
        !has(stableLen)
      ) {
        live.push({ hashes: hashes.slice(0, stableLen), exp: stamp + ttl, ttl });
      }
      read = hit;
      write = cacheable ? total - hit : 0;
      state.set(id, live);
    }

    const fresh = total - read - write;
    const out = Math.round(turn.outputTokens * (a.outputMultiplier?.[id] ?? 1));
    let cost =
      fresh * model.input +
      write * model.cacheWrite[lifetimeId]! +
      read * model.cacheRead +
      out * model.output;
    if (turn.minTier !== undefined && model.tier < turn.minTier && a.tierPolicy === 'penalty') {
      const permille = a.retryPenaltyPermille ?? 0;
      const q = Math.floor(cost / 1000);
      cost += q * permille + Math.round(((cost - q * 1000) * permille) / 1000);
    }
    rows.push({ read, write, fresh, cost });
  });
  return rows;
}
