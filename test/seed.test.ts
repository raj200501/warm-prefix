/**
 * The seed of the property tests: fixed by default, taken from WARM_PREFIX_FC_SEED otherwise.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SEED } from './setup.js';

describe('the seed of the property tests', () => {
  it('is the same on every run unless WARM_PREFIX_FC_SEED asks for another', () => {
    const asked = process.env['WARM_PREFIX_FC_SEED'] ?? '';
    const seed = fc.readConfigureGlobal().seed;
    if (asked === 'random') expect(seed).toBeUndefined();
    else expect(seed).toBe(asked === '' ? DEFAULT_SEED : Number(asked));
  });

  it('gives a property the same cases twice', () => {
    const draw = (): number[] => {
      const seen: number[] = [];
      fc.assert(
        fc.property(fc.integer(), (n) => {
          seen.push(n);
        }),
        { numRuns: 20 },
      );
      return seen;
    };
    if (process.env['WARM_PREFIX_FC_SEED'] !== 'random') expect(draw()).toEqual(draw());
  });
});
