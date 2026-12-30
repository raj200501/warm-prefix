/**
 * Money arithmetic.
 *
 * Prices are integers in micro-dollars per million tokens (so $3.00 per MTok is 3_000_000).
 * A line item of `n` tokens at price `p` therefore costs exactly `n * p` picodollars
 * (1e-12 USD), and no division happens until a value is formatted. Every sum is checked
 * against Number.MAX_SAFE_INTEGER (about $9,007 per total); past that the library throws
 * instead of rounding silently.
 */

/** Integer count of picodollars (1e-12 USD). */
export type Pico = number;

export const PICO_PER_USD = 1_000_000_000_000;
export const PICO_PER_MICRO_USD = 1_000_000;

/** Returns `n` unchanged if it is an exactly representable integer, throws otherwise. */
export function checked(n: number): Pico {
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(
      `cost ${String(n)} is not an exactly representable integer number of picodollars`,
    );
  }
  return n;
}

export function addCost(a: Pico, b: Pico): Pico {
  return checked(a + b);
}

/** Cost of `tokens` tokens at `microUsdPerMTok` micro-dollars per million tokens. */
export function tokenCost(tokens: number, microUsdPerMTok: number): Pico {
  return checked(tokens * microUsdPerMTok);
}

/** round(cost * permille / 1000) computed without leaving the exact integer range. */
export function scalePermille(cost: Pico, permille: number): Pico {
  const q = Math.floor(cost / 1000);
  const r = cost - q * 1000;
  return checked(q * permille + Math.round((r * permille) / 1000));
}

/** Converts a decimal dollars-per-million-tokens price to the integer representation. */
export function usdPerMTok(dollars: number): number {
  return Math.round(dollars * 1_000_000);
}

/** Lossy conversion for display and ratios only. */
export function toUsd(pico: Pico): number {
  return pico / PICO_PER_USD;
}

/** Exact decimal formatting, rounded half away from zero to `digits` fractional digits (0..12). */
export function formatUsd(pico: Pico, digits = 6): string {
  if (!Number.isInteger(digits) || digits < 0 || digits > 12) {
    throw new RangeError('digits must be an integer between 0 and 12');
  }
  const negative = pico < 0;
  const abs = Math.abs(pico);
  const unit = 10 ** (12 - digits);
  const scale = 10 ** digits;
  const rounded = Math.floor(abs / unit) + (abs % unit >= unit / 2 && unit > 1 ? 1 : 0);
  const whole = Math.floor(rounded / scale);
  const frac = rounded % scale;
  const body =
    digits === 0 ? String(whole) : `${String(whole)}.${String(frac).padStart(digits, '0')}`;
  return `${negative && rounded !== 0 ? '-' : ''}$${body}`;
}
