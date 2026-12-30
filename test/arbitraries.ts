/**
 * fast-check generators for random provider profiles and random small sessions.
 *
 * The sessions are deliberately adversarial for a cache simulator: prompts get truncated at
 * arbitrary depths, earlier content is re-appended (a tiny hash alphabet makes prefixes recur),
 * segments can be empty, and gaps straddle the lifetimes by one millisecond either way.
 */
import fc from 'fast-check';
import {
  PROFILE_SCHEMA,
  TRACE_SCHEMA,
  type Assumptions,
  type ModelPrices,
  type Profile,
  type Segment,
  type SegmentKind,
  type Session,
  type Turn,
} from '../src/types.js';

export interface Instance {
  profile: Profile;
  session: Session;
  assumptions: Assumptions;
}

const TOKEN_CHOICES = [0, 1, 300, 800, 1024, 1500, 5000, 20000] as const;
const GAP_CHOICES = [
  0, 1_000, 60_000, 240_000, 299_999, 300_000, 300_001, 900_000, 3_599_999, 3_600_000, 3_600_001,
  7_200_000,
] as const;
const DURATION_CHOICES = [0, 500, 30_000, 400_000] as const;
const KINDS: readonly SegmentKind[] = ['system', 'tools', 'user', 'tool_result', 'assistant'];

const arbModel = (i: number): fc.Arbitrary<ModelPrices> =>
  fc
    .record({
      tier: fc.integer({ min: 1, max: 3 }),
      inputUnits: fc.integer({ min: 1, max: 20 }),
      readFrac: fc.constantFrom(0.1, 0.25, 0.5, 1),
      shortMult: fc.constantFrom(1, 1.25),
      longMult: fc.constantFrom(1, 2),
      outMult: fc.integer({ min: 1, max: 5 }),
      min: fc.option(fc.constantFrom(0, 2048), { nil: undefined }),
    })
    .map((r) => {
      const input = r.inputUnits * 100_000;
      const m: ModelPrices = {
        id: `m${String(i)}`,
        tier: r.tier,
        input,
        cacheRead: Math.round(input * r.readFrac),
        cacheWrite: { s: Math.round(input * r.shortMult), l: Math.round(input * r.longMult) },
        output: input * r.outMult,
      };
      if (r.min !== undefined) m.minCacheableTokens = r.min;
      return m;
    });

export const arbProfile = (maxModels: number): fc.Arbitrary<Profile> =>
  fc
    .record({
      mode: fc.constantFrom<'explicit' | 'automatic'>('explicit', 'automatic'),
      refreshOnRead: fc.boolean(),
      defaultLifetime: fc.constantFrom('s', 'l'),
      minCacheableTokens: fc.constantFrom(0, 500, 1024, 4000),
      maxBreakpoints: fc.integer({ min: 1, max: 4 }),
      lookbackBlocks: fc.constantFrom(1, 2, 3, 20),
      readGranularityTokens: fc.constantFrom(1, 128),
      ttlAnchor: fc.constantFrom<'start' | 'end'>('start', 'end'),
      models: fc
        .integer({ min: 1, max: maxModels })
        .chain((n) => fc.tuple(...Array.from({ length: n }, (_, i) => arbModel(i)))),
    })
    .map((r): Profile => ({
      schema: PROFILE_SCHEMA,
      id: 'random',
      description: 'random test profile',
      asOf: '2026-01-01',
      synthetic: true,
      cache: {
        mode: r.mode,
        lifetimes: [
          { id: 's', ttlMs: 300_000 },
          { id: 'l', ttlMs: 3_600_000 },
        ],
        defaultLifetime: r.defaultLifetime,
        refreshOnRead: r.refreshOnRead,
        minCacheableTokens: r.minCacheableTokens,
        maxBreakpoints: r.maxBreakpoints,
        lookbackBlocks: r.lookbackBlocks,
        readGranularityTokens: r.readGranularityTokens,
        ttlAnchor: r.ttlAnchor,
      },
      models: r.models,
    }));

interface Recipe {
  cut: number | undefined;
  append: { hash: number; kind: number }[];
  gap: number;
  duration: number;
  model: number;
  minTier: number | undefined;
  outputTokens: number;
  lifetime: string | undefined;
}

const arbRecipe: fc.Arbitrary<Recipe> = fc.record({
  // undefined keeps the whole previous prompt; a number keeps that fraction of it.
  cut: fc.oneof(
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 2, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) },
  ),
  append: fc.array(
    fc.record({ hash: fc.integer({ min: 0, max: 5 }), kind: fc.integer({ min: 0, max: 4 }) }),
    {
      maxLength: 3,
    },
  ),
  gap: fc.constantFrom(...GAP_CHOICES),
  duration: fc.constantFrom(...DURATION_CHOICES),
  model: fc.nat(),
  minTier: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
  outputTokens: fc.constantFrom(0, 1, 250, 4000),
  lifetime: fc.constantFrom(undefined, 's', 'l'),
});

/**
 * Builds a session from recipes. With `mixedLifetimes` false every turn uses the default class.
 *
 * Style "random" draws each block's content independently. Style "rewind" derives content from
 * the block's position with one of two variants, so a prompt that is cut back and extended
 * again usually reproduces blocks it held before: prefixes leave the prompt and return, which
 * is the pattern that separates sound state reductions from unsound ones.
 */
export function buildSession(
  profile: Profile,
  recipes: readonly Recipe[],
  tokenTable: readonly number[],
  mixedLifetimes: boolean,
  style: 'random' | 'rewind' = 'random',
): Session {
  const maxTier = Math.max(...profile.models.map((m) => m.tier));
  const turns: Turn[] = [];
  let length = 0;
  let clock = 0;
  for (const r of recipes) {
    const keep = Math.min(r.cut === undefined ? length : Math.floor(r.cut * (length + 1)), length);
    const append: Segment[] = r.append.map((s, i) => {
      if (style === 'rewind') {
        const position = keep + i;
        const variant = s.hash < 4 ? 0 : 1;
        return {
          kind: position === 0 ? 'system' : position === 1 ? 'tools' : KINDS[2 + (position % 3)]!,
          tokens: tokenTable[(position + 3 * variant) % tokenTable.length]!,
          hash: `p${String(position)}v${String(variant)}`,
        };
      }
      return {
        // The first block of a fresh prompt is usually a system block, as in real sessions.
        kind: keep === 0 && i === 0 && s.kind > 1 ? 'system' : KINDS[s.kind]!,
        tokens: tokenTable[s.hash]!,
        hash: `h${String(s.hash)}`,
      };
    });
    clock += r.gap;
    const minTier = r.minTier === undefined ? undefined : Math.min(r.minTier, maxTier);
    const feasible = profile.models.filter((m) => minTier === undefined || m.tier >= minTier);
    const turn: Turn = {
      startMs: clock,
      endMs: clock + r.duration,
      model: feasible[r.model % feasible.length]!.id,
      keep,
      append,
      outputTokens: r.outputTokens,
    };
    if (minTier !== undefined) turn.minTier = minTier;
    if (mixedLifetimes && r.lifetime !== undefined) turn.lifetime = r.lifetime;
    turns.push(turn);
    length = turn.keep + append.length;
  }
  return { schema: TRACE_SCHEMA, id: 'random', turns };
}

export interface InstanceOptions {
  maxTurns: number;
  maxModels: number;
  /** Per-turn lifetime classes. The scheduler assumes one class per run, so its tests turn this off. */
  mixedLifetimes: boolean;
}

export const arbInstance = (o: InstanceOptions): fc.Arbitrary<Instance> =>
  arbProfile(o.maxModels).chain((profile) =>
    fc
      .record({
        recipes: fc.array(arbRecipe, { minLength: 1, maxLength: o.maxTurns }),
        tokenTable: fc.array(fc.constantFrom(...TOKEN_CHOICES), { minLength: 6, maxLength: 6 }),
        anchored: fc.boolean(),
        ratios: fc.array(fc.constantFrom(1, 1, 0.9, 1.15), { minLength: 3, maxLength: 3 }),
        outputs: fc.array(fc.constantFrom(1, 1, 1.3), { minLength: 3, maxLength: 3 }),
        penalty: fc.constantFrom(undefined, undefined, 0, 250, 1000),
        // A global lifetime override makes the run single-class again; keep it rare.
        lifetime: fc.constantFrom(
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          's',
          'l',
        ),
        style: fc.constantFrom<'random' | 'rewind'>('random', 'rewind'),
      })
      .map((r): Instance => {
        const assumptions: Assumptions = {
          placement:
            profile.cache.mode === 'explicit' && profile.cache.maxBreakpoints < 2
              ? 'tail'
              : r.anchored
                ? 'anchored'
                : 'tail',
          tokenizerRatio: Object.fromEntries(profile.models.map((m, i) => [m.id, r.ratios[i]!])),
          outputMultiplier: Object.fromEntries(profile.models.map((m, i) => [m.id, r.outputs[i]!])),
        };
        if (r.penalty !== undefined) {
          assumptions.tierPolicy = 'penalty';
          assumptions.retryPenaltyPermille = r.penalty;
        }
        if (o.mixedLifetimes && r.lifetime !== undefined) assumptions.lifetime = r.lifetime;
        return {
          profile,
          session: buildSession(profile, r.recipes, r.tokenTable, o.mixedLifetimes, r.style),
          assumptions,
        };
      }),
  );
