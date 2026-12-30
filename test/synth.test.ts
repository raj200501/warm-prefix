/**
 * The generator: reproducible from a seed, valid as a trace, and shaped as documented.
 */
import { describe, expect, it } from 'vitest';
import {
  expandPrompts,
  loadProfile,
  parseTrace,
  replay,
  SCENARIO_NAMES,
  SCENARIOS,
  serializeTrace,
  synthesize,
} from '../src/index.js';

const profile = loadProfile('generic-explicit');

describe('synthesize', () => {
  it('gives the same sessions for the same seed and different ones for another', () => {
    for (const scenario of SCENARIO_NAMES) {
      const a = serializeTrace(synthesize({ scenario, seed: 7, sessions: 2 }));
      const b = serializeTrace(synthesize({ scenario, seed: 7, sessions: 2 }));
      const c = serializeTrace(synthesize({ scenario, seed: 8, sessions: 2 }));
      expect(a).toBe(b);
      expect(a).not.toBe(c);
    }
  });

  it('generates session i independently of how many sessions are asked for', () => {
    const three = synthesize({ scenario: 'interactive', seed: 3, sessions: 3 });
    const one = synthesize({ scenario: 'interactive', seed: 3, sessions: 1 });
    expect(three[0]).toEqual(one[0]);
  });

  it('writes valid traces that survive a round trip and are labelled synthetic', () => {
    for (const scenario of SCENARIO_NAMES) {
      const sessions = synthesize({ scenario, seed: 11, sessions: 2 });
      expect(parseTrace(serializeTrace(sessions))).toEqual(sessions);
      for (const s of sessions) {
        expect(s.meta).toMatchObject({ synthetic: true, scenario, seed: 11 });
        expect(replay(s, profile).warnings).toEqual([]);
      }
    }
  });

  it('keeps main sessions within the documented shape', () => {
    for (const scenario of SCENARIO_NAMES) {
      const p = SCENARIOS[scenario];
      const mains = synthesize({ scenario, seed: 5, sessions: 4 }).filter((s) => !s.parent);
      expect(mains).toHaveLength(4);
      for (const s of mains) {
        const requests = s.turns.filter((t) => t.summarizer !== true).length;
        expect(requests).toBeGreaterThanOrEqual(p.turns[0]);
        expect(requests).toBeLessThanOrEqual(p.turns[1]);
        const first = s.turns[0]!;
        expect(first.append.slice(0, 2).map((x) => x.tokens)).toEqual([
          p.systemTokens,
          p.toolsTokens,
        ]);
        // Starts never go backwards, and every turn names a tier a model of the profile has.
        s.turns.forEach((t, i) => {
          if (i > 0) expect(t.startMs).toBeGreaterThanOrEqual(s.turns[i - 1]!.startMs);
          expect([1, 2, 3]).toContain(t.minTier);
        });
        // Prompts stay near the compaction threshold when there is one.
        if (p.compactAtTokens > 0) {
          for (const prompt of expandPrompts(s.turns)) {
            const size = prompt.reduce((n, x) => n + x.tokens, 0);
            expect(size).toBeLessThanOrEqual(p.compactAtTokens + 60_000);
          }
        }
      }
    }
  });

  it('compacts long sessions through a summarisation request and a rewritten turn', () => {
    const s = synthesize({ scenario: 'implementation', seed: 2 })[0]!;
    const rewrites = s.turns.filter((t) => t.compaction);
    expect(rewrites.length).toBeGreaterThan(0);
    s.turns.forEach((t, i) => {
      if (!t.compaction) return;
      const before = s.turns[i - 1]!;
      expect(before.summarizer).toBe(true);
      expect(before.outputTokens).toBe(t.compaction.summaryTokens);
      expect(t.keep).toBe(2);
      expect(t.append[0]).toMatchObject({ kind: 'summary', tokens: t.compaction.summaryTokens });
    });
  });

  it('gives a mission worker subagents that fork the parent prompt or start from a brief', () => {
    const sessions = synthesize({ scenario: 'mission', seed: 4, sessions: 2 });
    const workers = sessions.filter((s) => s.parent);
    expect(workers.length).toBeGreaterThan(2);
    expect(new Set(workers.map((w) => w.parent!.mode))).toEqual(new Set(['fork', 'spec']));
    for (const w of workers) {
      const parent = sessions.find((s) => s.id === w.parent!.session)!;
      const spawn = parent.turns[w.parent!.turn]!;
      expect(spawn.spawns).toEqual([{ childSession: w.id, mode: w.parent!.mode }]);
      expect(w.turns[0]!.startMs).toBeGreaterThanOrEqual(spawn.endMs);
      const first = w.turns[0]!.append;
      if (w.parent!.mode === 'fork') {
        // The child's first prompt repeats the parent's prompt at the spawning turn.
        const prompt = expandPrompts(parent.turns)[w.parent!.turn]!;
        expect(first.slice(0, prompt.length)).toEqual(prompt);
        expect(first.length).toBe(prompt.length + 2);
      } else {
        expect(first.map((x) => x.kind)).toEqual(['system', 'tools', 'user']);
      }
      for (const t of w.turns) expect(t.minTier).toBeLessThan(3);
    }
  });

  it('accepts custom parameters', () => {
    const custom = {
      ...SCENARIOS.interactive,
      turns: [5, 5] as [number, number],
      phases: [{ tier: 2, weight: 1, meanTurns: 4 }],
    };
    const [s] = synthesize({ scenario: custom, seed: 1, model: 'syn-medium', idPrefix: 'mine' });
    expect(s!.id).toBe('mine-1-0');
    expect(s!.turns).toHaveLength(5);
    expect(s!.turns.every((t) => t.model === 'syn-medium' && t.minTier === 2)).toBe(true);
    expect(s!.meta).toMatchObject({ scenario: 'custom' });
  });
});
