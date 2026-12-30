import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addCost,
  checked,
  formatUsd,
  scalePermille,
  tokenCost,
  toUsd,
  usdPerMTok,
} from '../src/index.js';

describe('money', () => {
  it('prices tokens as exact integers', () => {
    // 1,234,567 tokens at $0.30 per MTok is exactly $0.3703701.
    expect(tokenCost(1_234_567, usdPerMTok(0.3))).toBe(370_370_100_000);
    expect(formatUsd(370_370_100_000, 7)).toBe('$0.3703701');
    expect(usdPerMTok(0.01875)).toBe(18_750);
  });

  it('formats without floating point drift', () => {
    expect(formatUsd(0)).toBe('$0.000000');
    expect(formatUsd(1_000_000_000_000, 2)).toBe('$1.00');
    expect(formatUsd(1_005_000_000_000, 2)).toBe('$1.01');
    expect(formatUsd(1_004_999_999_999, 2)).toBe('$1.00');
    expect(formatUsd(-2_500_000_000_000, 0)).toBe('-$3');
    expect(formatUsd(-1, 6)).toBe('$0.000000');
    expect(formatUsd(123_456_789_012_345, 12)).toBe('$123.456789012345');
    expect(() => formatUsd(1, 13)).toThrow(RangeError);
  });

  it('agrees with BigInt formatting for every digit count', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        fc.integer({ min: 0, max: 12 }),
        (p, digits) => {
          const unit = 10n ** BigInt(12 - digits);
          const rounded = (BigInt(p) + unit / 2n) / unit;
          const scale = 10n ** BigInt(digits);
          const expected =
            digits === 0
              ? '$' + String(rounded)
              : '$' + String(rounded / scale) + '.' + String(rounded % scale).padStart(digits, '0');
          expect(formatUsd(p, digits)).toBe(expected);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it('refuses to leave the exact integer range', () => {
    expect(() => addCost(Number.MAX_SAFE_INTEGER, 1)).toThrow(RangeError);
    expect(() => tokenCost(10_000_000_000, 100_000_000)).toThrow(RangeError);
    expect(() => checked(0.5)).toThrow(RangeError);
    expect(addCost(Number.MAX_SAFE_INTEGER - 1, 1)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('scales by thousandths exactly', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 9_000_000_000_000 }),
        fc.integer({ min: 0, max: 1000 }),
        (cost, permille) => {
          // round-half-up of cost * permille / 1000, computed with BigInt.
          const exact = (BigInt(cost) * BigInt(permille) * 2n + 1000n) / 2000n;
          expect(BigInt(scalePermille(cost, permille))).toBe(exact);
        },
      ),
      { numRuns: 2000 },
    );
    expect(scalePermille(1_000, 250)).toBe(250);
    expect(scalePermille(999, 0)).toBe(0);
  });

  it('converts to dollars for display', () => {
    expect(toUsd(2_500_000_000_000)).toBe(2.5);
  });
});
