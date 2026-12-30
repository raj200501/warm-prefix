/**
 * The profiles shipped in profiles/: every one must validate, carry a date, and, when it records
 * a real price sheet, say where the numbers were read.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  listProfiles,
  loadProfile,
  parseProfile,
  ProfileError,
  replay,
  TRACE_SCHEMA,
  validateProfile,
} from '../src/index.js';
import type { Segment, Session } from '../src/index.js';

const seg = (kind: Segment['kind'], tokens: number, hash: string): Segment => ({
  kind,
  tokens,
  hash,
});

describe('shipped profiles', () => {
  it('ships the three synthetic sheets and one dated recorded sheet', () => {
    expect(listProfiles()).toEqual([
      'claude-api-2026-12-30',
      'generic-automatic',
      'generic-explicit',
      'generic-narrow',
    ]);
  });

  it.each(listProfiles())('%s is valid, dated and honest about its origin', (id) => {
    const profile = loadProfile(id);
    expect(profile.id).toBe(id);
    expect(profile.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(profile.description.length).toBeGreaterThan(40);
    if (profile.synthetic) {
      expect(profile.description).toMatch(/synthetic/i);
    } else {
      // A recorded sheet names its date in its id and says where the numbers came from.
      expect(profile.id.endsWith(profile.asOf)).toBe(true);
      expect(profile.sources?.length).toBeGreaterThan(0);
      for (const url of profile.sources ?? []) expect(url).toMatch(/^https:\/\//);
      expect(profile.description).toMatch(/snapshot/);
    }
    for (const m of profile.models) {
      expect(m.cacheRead).toBeLessThanOrEqual(m.input);
      for (const l of profile.cache.lifetimes) {
        expect(m.cacheWrite[l.id]).toBeGreaterThanOrEqual(m.cacheRead);
      }
    }
  });

  it('refuses a recorded sheet without sources, and sources that are not strings', () => {
    const recorded = structuredClone(loadProfile('claude-api-2026-12-30')) as unknown as Record<
      string,
      unknown
    >;
    delete recorded['sources'];
    expect(() => validateProfile(recorded)).toThrowError(ProfileError);
    expect(() => validateProfile(recorded)).toThrowError(/must list its sources/);
    expect(() => validateProfile({ ...recorded, sources: [] })).toThrowError(
      /must list its sources/,
    );
    expect(() => validateProfile({ ...recorded, sources: [7] })).toThrowError(
      /sources must be an array of non-empty strings/,
    );
    // Synthetic sheets need none.
    expect(() => validateProfile({ ...recorded, synthetic: true })).not.toThrow();
  });

  it('reads a profile file that starts with a byte order mark', () => {
    const text = readFileSync(
      new URL('../profiles/generic-explicit.json', import.meta.url),
      'utf8',
    );
    expect(parseProfile(`\uFEFF${text}`).id).toBe('generic-explicit');
    expect(() => parseProfile('{')).toThrowError(/profile is not valid JSON/);
  });
});

describe('claude-api-2026-12-30', () => {
  const profile = loadProfile('claude-api-2026-12-30');
  const model = (id: string) => profile.models.find((m) => m.id === id)!;

  it('holds the published multipliers: writes 1.25x and 2x input, reads per model family', () => {
    for (const m of profile.models) {
      expect(m.cacheWrite['5m']).toBe(m.input * 1.25);
      expect(m.cacheWrite['1h']).toBe(m.input * 2);
      expect(m.output).toBe(m.input * 5);
    }
    expect(model('claude-fable-5-2').cacheRead).toBe(model('claude-fable-5-2').input * 0.025);
    expect(model('claude-opus-5-6').cacheRead).toBe(model('claude-opus-5-6').input * 0.05);
    expect(model('claude-sonnet-5-6').cacheRead).toBe(model('claude-sonnet-5-6').input * 0.05);
    expect(model('claude-haiku-4-5').cacheRead).toBe(model('claude-haiku-4-5').input * 0.1);
    expect(profile.cache).toMatchObject({
      mode: 'explicit',
      defaultLifetime: '5m',
      refreshOnRead: true,
      minCacheableTokens: 512,
      maxBreakpoints: 4,
      lookbackBlocks: 20,
      ttlAnchor: 'start',
    });
    expect(model('claude-haiku-4-5').minCacheableTokens).toBe(4096);
  });

  it('prices a hand-checked session', () => {
    const session: Session = {
      schema: TRACE_SCHEMA,
      id: 'hand',
      turns: [
        {
          // 10,000 tokens written for 5 minutes at $2.50 per MTok, 500 out at $10 per MTok.
          startMs: 0,
          endMs: 4000,
          model: 'claude-sonnet-5-6',
          keep: 0,
          append: [seg('system', 6000, 'sys'), seg('user', 4000, 'task')],
          outputTokens: 500,
        },
        {
          // 10,000 read at $0.10 per MTok, 2,000 written, 300 out.
          startMs: 60_000,
          endMs: 64_000,
          model: 'claude-sonnet-5-6',
          keep: 2,
          append: [seg('tool_result', 2000, 'r1')],
          outputTokens: 300,
        },
        {
          // First request on the small model: nothing of its own to read, 13,000 written at
          // $1.25 per MTok, 200 out at $5 per MTok.
          startMs: 120_000,
          endMs: 123_000,
          model: 'claude-haiku-4-5',
          keep: 3,
          append: [seg('tool_result', 1000, 'r2')],
          outputTokens: 200,
        },
        {
          // A rewrite to 3,000 tokens. That is under the small model's 4,096-token minimum, so
          // nothing is cached: 3,000 at the plain input price of $1 per MTok.
          startMs: 180_000,
          endMs: 182_000,
          model: 'claude-haiku-4-5',
          keep: 0,
          append: [seg('system', 3000, 'short')],
          outputTokens: 100,
        },
      ],
    };
    const ledger = replay(session, profile);
    expect(
      ledger.turns.map((c) => [c.freshTokens, c.cacheWriteTokens, c.cacheReadTokens, c.total]),
    ).toEqual([
      [0, 10_000, 0, 25_000_000_000 + 5_000_000_000],
      [0, 2_000, 10_000, 1_000_000_000 + 5_000_000_000 + 3_000_000_000],
      [0, 13_000, 0, 16_250_000_000 + 1_000_000_000],
      [3_000, 0, 0, 3_000_000_000 + 500_000_000],
    ]);
    // $0.0300 + $0.0090 + $0.01725 + $0.0035
    expect(ledger.totals.total).toBe(59_750_000_000);
    expect(ledger.profileAsOf).toBe('2026-12-30');
  });
});
