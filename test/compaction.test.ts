/**
 * recompact: the same session with compactions removed or re-placed.
 */
import { describe, expect, it } from 'vitest';
import {
  expandPrompts,
  loadProfile,
  recompact,
  replay,
  synthesize,
  TRACE_SCHEMA,
  TraceError,
} from '../src/index.js';
import type { Segment, Session, Turn } from '../src/index.js';

const profile = loadProfile('generic-explicit');
const size = (prompt: readonly Segment[]): number => prompt.reduce((n, s) => n + s.tokens, 0);

/** Lead of 3,000 tokens, then 1,000 tokens per turn. */
function growing(turns: number): Session {
  const list: Turn[] = [];
  for (let i = 0; i < turns; i++) {
    list.push({
      startMs: i * 10_000,
      endMs: i * 10_000 + 1_000,
      model: 'syn-large',
      keep: i === 0 ? 0 : 2 + i,
      append:
        i === 0
          ? [
              { kind: 'system', tokens: 2_000, hash: 'sys' },
              { kind: 'tools', tokens: 1_000, hash: 'tools' },
              { kind: 'user', tokens: 1_000, hash: 'c0' },
            ]
          : [{ kind: 'tool_result', tokens: 1_000, hash: `c${String(i)}` }],
      outputTokens: 100,
    });
  }
  return { schema: TRACE_SCHEMA, id: 'growing', turns: list };
}

describe('recompact', () => {
  it('places compactions where the prompt would exceed the threshold', () => {
    // Prompts would be 4,000, 5,000, 6,000, ... A 6,500 limit with 500-token summaries:
    // turn 3 would reach 7,000, so it is preceded by a summarisation request and restarts at
    // 3,000 + 500 + 1,000 = 4,500; then 5,500, 6,500, and the next compaction.
    const out = recompact(growing(8), {
      thresholdTokens: 6_500,
      summaryTokens: 500,
      instructionTokens: 200,
    });
    const prompts = expandPrompts(out.turns).map(size);
    expect(prompts).toEqual([4_000, 5_000, 6_000, 6_200, 4_500, 5_500, 6_500, 6_700, 4_500, 5_500]);
    expect(out.turns.map((t) => t.summarizer === true)).toEqual([
      false,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
      false,
      false,
    ]);
    const request = out.turns[3]!;
    expect(request).toMatchObject({ keep: 5, outputTokens: 500, startMs: 30_000, endMs: 30_000 });
    expect(request.append).toEqual([
      { kind: 'user', tokens: 200, hash: 'recompact-1-instruction' },
    ]);
    const rewritten = out.turns[4]!;
    expect(rewritten.keep).toBe(2);
    expect(rewritten.append).toEqual([
      { kind: 'summary', tokens: 500, hash: 'recompact-1-summary' },
      { kind: 'tool_result', tokens: 1_000, hash: 'c3' },
    ]);
    expect(rewritten.compaction).toEqual({ droppedTokens: 3_000, summaryTokens: 500 });
    expect(out.meta).toMatchObject({ recompacted: { thresholdTokens: 6_500, compactions: 2 } });
    // The input is untouched and the result prices without warnings.
    expect(growing(8).turns).toHaveLength(8);
    expect(replay(out, profile).warnings).toEqual([]);
  });

  it('leaves a session alone when nothing exceeds the threshold', () => {
    const s = growing(5);
    expect(recompact(s, { thresholdTokens: 0 }).turns).toEqual(s.turns);
    expect(recompact(s, { thresholdTokens: 1_000_000 }).turns).toEqual(s.turns);
  });

  it('gives the summarisation request the tier and lifetime it is told to', () => {
    const s = growing(5);
    s.turns.forEach((t) => (t.lifetime = '1h'));
    const out = recompact(s, { thresholdTokens: 5_500, summarizerTier: 2 });
    const request = out.turns.find((t) => t.summarizer)!;
    expect(request.minTier).toBe(2);
    expect(request.lifetime).toBe('1h');
    expect(request.append[0]!.tokens).toBe(300);
    expect(request.outputTokens).toBe(4_000);
  });

  it('undoes recorded compactions and keeps what every turn added', () => {
    const s = synthesize({ scenario: 'implementation', seed: 2 })[0]!;
    const recorded = s.turns.filter((t) => t.compaction).length;
    expect(recorded).toBeGreaterThan(0);
    const never = recompact(s, { thresholdTokens: 0 });
    expect(never.turns.some((t) => t.summarizer === true || t.compaction !== undefined)).toBe(
      false,
    );
    expect(never.turns).toHaveLength(s.turns.length - recorded);
    // The prompt only grows, and it ends with every non-summary segment the session added.
    never.turns.forEach((t, i) => {
      if (i > 0) expect(t.keep).toBe(never.turns[i - 1]!.keep + never.turns[i - 1]!.append.length);
    });
    const wanted = s.turns
      .flatMap((t) => (t.summarizer ? t.append.slice(0, -1) : t.append))
      .filter((x) => x.kind !== 'summary');
    expect(expandPrompts(never.turns).at(-1)).toEqual(wanted);
    // Re-placing at the generator's own threshold compacts about as often as it did.
    const again = recompact(s, { thresholdTokens: 150_000, summaryTokens: 4_500 });
    const placed = again.turns.filter((t) => t.compaction).length;
    expect(Math.abs(placed - recorded)).toBeLessThanOrEqual(1);
    for (const prompt of expandPrompts(again.turns)) expect(size(prompt)).toBeLessThan(151_000);
    // Never compacting costs more than compacting at the threshold on this session.
    expect(replay(never, profile).totals.total).toBeGreaterThan(
      replay(again, profile).totals.total,
    );
  });

  it('refuses a truncation that is not a compaction', () => {
    const s = growing(4);
    s.turns[2]!.keep = 3;
    expect(() => recompact(s, { thresholdTokens: 0 })).toThrowError(TraceError);
  });
});
