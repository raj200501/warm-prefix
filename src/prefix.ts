/**
 * Prefix tree of every prompt in a session.
 *
 * Each node is one segment occurrence; the path from the root to a node is a prompt prefix.
 * Nodes are interned by (parent, kind, content hash), so two turns share a node exactly when
 * their prompts share that prefix block for block. Cache entries are then just node ids, "is a prefix
 * of" is an ancestor test, and the longest common prefix is a lowest common ancestor.
 */
import type { Turn } from './types.js';

export class TraceError extends Error {
  override readonly name = 'TraceError';
}

export interface PrefixTree {
  /** Node 0 is the empty prefix. */
  readonly nodeCount: number;
  readonly turnCount: number;
  readonly parent: Int32Array;
  /** Number of segments on the path from the root. */
  readonly depth: Int32Array;
  /** Recorded token count of the node's own segment. */
  readonly segTokens: Float64Array;
  /** 1 when the node belongs to a leading run of system/tools segments, so it can be a stable boundary. */
  readonly lead: Uint8Array;
  /** Deepest node of the leading system/tools run on the path to the node, 0 if there is none. */
  readonly stableAnc: Int32Array;
  /** Euler tour interval; a is an ancestor-or-self of b iff tin[a] <= tin[b] && tout[b] <= tout[a]. */
  readonly tin: Int32Array;
  readonly tout: Int32Array;
  /** Last node of each turn's prompt. */
  readonly turnTail: Int32Array;
  /** End of the leading run of system/tools segments of each turn's prompt, 0 if there is none. */
  readonly turnStable: Int32Array;
  /** First interval of turn indices during which the node is on the prompt path. */
  readonly useStart: Int32Array;
  readonly useEnd: Int32Array;
  /** Further [start, end] pairs for nodes that leave the prompt and come back. */
  readonly extraUse: ReadonlyMap<number, readonly number[]>;
  /** Cumulative token counts per tokenizer ratio, filled on demand. */
  readonly cumCache: Map<number, Float64Array>;
}

export function buildPrefixTree(turns: readonly Turn[]): PrefixTree {
  const parent: number[] = [0];
  const depth: number[] = [0];
  const segTokens: number[] = [0];
  const lead: boolean[] = [true];
  const stableAnc: number[] = [0];
  const children: Map<string, number>[] = [new Map()];
  const openAt: number[] = [-1];
  const useStart: number[] = [0];
  const useEnd: number[] = [-1];
  const extraUse = new Map<number, number[]>();
  const turnTail = new Int32Array(turns.length);
  const turnStable = new Int32Array(turns.length);
  const path: number[] = [0];

  const close = (v: number, end: number): void => {
    const start = openAt[v]!;
    openAt[v] = -1;
    if (start < 0 || end < start) return;
    if (useEnd[v]! < useStart[v]!) {
      useStart[v] = start;
      useEnd[v] = end;
    } else {
      let list = extraUse.get(v);
      if (!list) {
        list = [];
        extraUse.set(v, list);
      }
      list.push(start, end);
    }
  };

  turns.forEach((turn, t) => {
    if (!Number.isInteger(turn.keep) || turn.keep < 0 || turn.keep > path.length - 1) {
      throw new TraceError(
        `turn ${String(t)}: keep=${String(turn.keep)} but the previous prompt has ${String(path.length - 1)} segments`,
      );
    }
    while (path.length - 1 > turn.keep) close(path.pop()!, t - 1);
    for (const seg of turn.append) {
      const cur = path[path.length - 1]!;
      // The block's role is part of what the provider hashes, so it is part of the identity.
      const key = `${seg.kind}\u0000${seg.hash}`;
      let child = children[cur]!.get(key);
      if (child === undefined) {
        child = parent.length;
        parent.push(cur);
        depth.push(depth[cur]! + 1);
        segTokens.push(seg.tokens);
        const isLead = lead[cur]! && (seg.kind === 'system' || seg.kind === 'tools');
        lead.push(isLead);
        stableAnc.push(isLead ? child : stableAnc[cur]!);
        children.push(new Map());
        openAt.push(-1);
        useStart.push(0);
        useEnd.push(-1);
        children[cur]!.set(key, child);
      } else if (segTokens[child] !== seg.tokens) {
        throw new TraceError(
          `turn ${String(t)}: segment hash "${seg.hash}" appears with ${String(seg.tokens)} tokens but was ${String(segTokens[child])} before at the same position`,
        );
      }
      openAt[child] = t;
      path.push(child);
    }
    const tail = path[path.length - 1]!;
    turnTail[t] = tail;
    turnStable[t] = stableAnc[tail]!;
  });
  for (let i = path.length - 1; i >= 1; i--) close(path[i]!, turns.length - 1);

  const n = parent.length;
  const tin = new Int32Array(n);
  const tout = new Int32Array(n);
  const kids: number[][] = Array.from({ length: n }, () => []);
  for (let v = 1; v < n; v++) kids[parent[v]!]!.push(v);
  let clock = 0;
  const stack: number[] = [0];
  const cursor = new Int32Array(n);
  tin[0] = clock++;
  while (stack.length > 0) {
    const v = stack[stack.length - 1]!;
    const list = kids[v]!;
    const c = cursor[v]!;
    if (c < list.length) {
      cursor[v] = c + 1;
      const w = list[c]!;
      tin[w] = clock++;
      stack.push(w);
    } else {
      tout[v] = clock - 1;
      stack.pop();
    }
  }

  return {
    nodeCount: n,
    turnCount: turns.length,
    parent: Int32Array.from(parent),
    depth: Int32Array.from(depth),
    segTokens: Float64Array.from(segTokens),
    lead: Uint8Array.from(lead, (b, v) => (b && v !== 0 ? 1 : 0)),
    stableAnc: Int32Array.from(stableAnc),
    tin,
    tout,
    turnTail,
    turnStable,
    useStart: Int32Array.from(useStart),
    useEnd: Int32Array.from(useEnd),
    extraUse,
    cumCache: new Map(),
  };
}

/** True when `a` is an ancestor of `b` or the same node, i.e. prefix `a` is a prefix of `b`. */
export function isPrefixOf(tree: PrefixTree, a: number, b: number): boolean {
  return tree.tin[a]! <= tree.tin[b]! && tree.tout[b]! <= tree.tout[a]!;
}

/** Deepest common ancestor of `a` and `b`. Walks up from `a`, which is cheap when a is near b's path. */
export function commonPrefix(tree: PrefixTree, a: number, b: number): number {
  let v = a;
  while (!isPrefixOf(tree, v, b)) v = tree.parent[v]!;
  return v;
}

/** Number of turns with index greater than `t` whose prompt contains node `v`. */
export function futureUses(tree: PrefixTree, v: number, t: number): number {
  let n = 0;
  const s = tree.useStart[v]!;
  const e = tree.useEnd[v]!;
  if (e > t && e >= s) n += e - Math.max(s, t + 1) + 1;
  const extra = tree.extraUse.get(v);
  if (extra) {
    for (let i = 0; i < extra.length; i += 2) {
      const s2 = extra[i]!;
      const e2 = extra[i + 1]!;
      if (e2 > t) n += e2 - Math.max(s2, t + 1) + 1;
    }
  }
  return n;
}

/**
 * Cumulative prompt tokens from the root to each node under a tokenizer ratio. Each segment is
 * scaled and rounded on its own, so a prefix has the same token count in every prompt.
 */
export function cumulativeTokens(tree: PrefixTree, ratio: number): Float64Array {
  const hit = tree.cumCache.get(ratio);
  if (hit) return hit;
  const cum = new Float64Array(tree.nodeCount);
  for (let v = 1; v < tree.nodeCount; v++) {
    const own = ratio === 1 ? tree.segTokens[v]! : Math.round(tree.segTokens[v]! * ratio);
    cum[v] = cum[tree.parent[v]!]! + own;
  }
  tree.cumCache.set(ratio, cum);
  return cum;
}
