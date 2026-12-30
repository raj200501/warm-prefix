/**
 * Plain-data types shared by every module. Nothing in here has behaviour.
 */
import type { Pico } from './money.js';

export const TRACE_SCHEMA = 'warm-prefix.trace/1';
export const PROFILE_SCHEMA = 'warm-prefix.profile/1';

export type SegmentKind =
  'system' | 'tools' | 'history' | 'assistant' | 'user' | 'tool_result' | 'summary' | 'other';

/** One contiguous block of the prompt. `hash` identifies its content; equal hash means equal bytes. */
export interface Segment {
  kind: SegmentKind;
  tokens: number;
  hash: string;
}

/** Provider-reported usage for one request, used by reconcile. */
export interface Usage {
  /** Input tokens billed at the full input price (neither read from nor written to the cache). */
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

export interface Spawn {
  /** Id of the child session, present in the same trace file when it was recorded. */
  childSession: string;
  /** fork: the child starts from the parent's prompt prefix. spec: it starts from a written brief. */
  mode: 'fork' | 'spec';
}

export interface Compaction {
  /** Prompt tokens removed from the prefix by the rewrite. */
  droppedTokens: number;
  /** Tokens of the summary that replaced them. */
  summaryTokens: number;
}

/**
 * One model request. The prompt is delta-encoded against the previous turn: the first `keep`
 * segments of the previous prompt are retained and `append` is added after them.
 */
export interface Turn {
  startMs: number;
  endMs: number;
  model: string;
  keep: number;
  append: Segment[];
  outputTokens: number;
  /** Idle or tool time after this turn ends, before the next one starts. Informational. */
  toolWaitMs?: number;
  /** Minimum capability tier a model needs to run this turn. */
  minTier?: number;
  compaction?: Compaction;
  /** True when this request produced the summary that the next turn's compaction installs. */
  summarizer?: boolean;
  spawns?: Spawn[];
  usage?: Usage;
  /** Lifetime class used for cache writes of this turn. Defaults to the profile default. */
  lifetime?: string;
}

/**
 * A minimal request that re-reads what one model has cached of the last prompt, to restart
 * its lifetime while the session is idle.
 */
export interface KeepAlive {
  /** The ping is sent in the gap after this turn index. */
  afterTurn: number;
  atMs: number;
  model: string;
}

export interface Session {
  schema: typeof TRACE_SCHEMA;
  id: string;
  /** Set when this session is a subagent. */
  parent?: { session: string; turn: number; mode: 'fork' | 'spec' };
  meta?: Record<string, unknown>;
  turns: Turn[];
  /**
   * Keep-alive requests the harness sent between turns. They were billed and they changed what
   * was cached, so `replay` prices them with the turns. In a trace file each is a `ping` line
   * after the turn it follows.
   */
  keepAlives?: KeepAlive[];
}

export interface LifetimeClass {
  id: string;
  ttlMs: number;
}

export interface CacheSemantics {
  /**
   * explicit: entries exist only at breakpoints a request placed (stable boundary and tail).
   * automatic: every request caches its whole prompt and a later request reads the longest
   * common prefix.
   */
  mode: 'explicit' | 'automatic';
  lifetimes: LifetimeClass[];
  defaultLifetime: string;
  /** Whether reading an entry restarts its lifetime. */
  refreshOnRead: boolean;
  /** Prefixes shorter than this are never cached. A model may override it. */
  minCacheableTokens: number;
  /** explicit mode: breakpoints a request may place. */
  maxBreakpoints: number;
  /** explicit mode: blocks checked backwards from a breakpoint when looking for an entry. */
  lookbackBlocks: number;
  /** automatic mode: cached reads are rounded down to min + k * granularity tokens. */
  readGranularityTokens: number;
  /** Whether a lifetime is counted from the start or the end of the request that set it. */
  ttlAnchor: 'start' | 'end';
}

/** Prices in integer micro-dollars per million tokens. */
export interface ModelPrices {
  id: string;
  /** Capability tier; higher is more capable. */
  tier: number;
  input: number;
  cacheRead: number;
  /** Cache write price per lifetime class id. */
  cacheWrite: Record<string, number>;
  output: number;
  minCacheableTokens?: number;
}

export interface Profile {
  schema: typeof PROFILE_SCHEMA;
  id: string;
  description: string;
  /** ISO date the prices and rules were recorded. A profile is never "current". */
  asOf: string;
  /** True when model names and prices are invented for illustration. */
  synthetic: boolean;
  /** Where the prices and rules were read. Required when `synthetic` is false. */
  sources?: string[];
  cache: CacheSemantics;
  models: ModelPrices[];
}

/** Knobs for counterfactual pricing. Every field is optional and defaults to "as recorded". */
export interface Assumptions {
  /** Per-model multiplier applied to recorded output tokens. */
  outputMultiplier?: Record<string, number>;
  /** Per-model multiplier applied to recorded prompt token counts, per segment. */
  tokenizerRatio?: Record<string, number>;
  /** hard: a model below a turn's minimum tier is infeasible. penalty: it pays extra. */
  tierPolicy?: 'hard' | 'penalty';
  /** With tierPolicy "penalty": extra cost of a below-tier turn, in thousandths of its cost. */
  retryPenaltyPermille?: number;
  /** Use this lifetime class for every cache write instead of the per-turn value. */
  lifetime?: string;
  /**
   * anchored: besides the tail, a breakpoint is placed on the deepest live entry, so a warm
   * prefix is always found. tail: only the lookback window before the tail is searched.
   */
  placement?: 'anchored' | 'tail';
  /** Keep-alive pings to insert between turns, in addition to the ones the trace records. */
  keepAlives?: KeepAlive[];
  /** Output tokens billed for one keep-alive ping. */
  keepAliveOutputTokens?: number;
  /** Maps model names found in a trace to model ids of the profile. */
  modelAliases?: Record<string, string>;
}

export interface CacheSummary {
  model: string;
  /** Live entries held for this model. */
  liveEntries: number;
  /** Tokens of the deepest live entry that is a prefix of the current prompt, 0 if none. */
  warmTokens: number;
  /** Expiry of that entry (ms), or of the longest-lived entry when none is on the prompt. */
  expiresAtMs: number;
}

export interface TurnCost {
  index: number;
  model: string;
  atMs: number;
  promptTokens: number;
  freshTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  lifetime: string;
  inputCost: Pico;
  cacheWriteCost: Pico;
  cacheReadCost: Pico;
  outputCost: Pico;
  /** Expected-retry surcharge for running below the turn's minimum tier. */
  penaltyCost: Pico;
  total: Pico;
  /** True when the model changed relative to the previous turn. */
  switched: boolean;
  cacheAfter: CacheSummary[];
}

export interface KeepAliveCost {
  afterTurn: number;
  model: string;
  atMs: number;
  /** Tokens read (and refreshed). 0 when nothing was alive, in which case the ping is free. */
  cacheReadTokens: number;
  outputTokens: number;
  total: Pico;
  /** Until when the prefix it read is cached now. Equal to `atMs` when nothing was alive. */
  expiresAtMs: number;
}

export interface Ledger {
  session: string;
  profile: string;
  profileAsOf: string;
  turns: TurnCost[];
  keepAlives: KeepAliveCost[];
  totals: {
    input: Pico;
    cacheWrite: Pico;
    cacheRead: Pico;
    output: Pico;
    penalty: Pico;
    keepAlive: Pico;
    total: Pico;
  };
  switches: number;
  /** Human-readable statements of what was held fixed while pricing. */
  assumptions: string[];
  warnings: string[];
}
