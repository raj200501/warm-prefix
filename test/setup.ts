/**
 * One fast-check seed for every property of a run.
 *
 * The default is fixed, so `npm test` runs the same cases on every machine and a first run
 * cannot fail on a case the continuous integration has not seen. WARM_PREFIX_FC_SEED picks
 * another seed, which is how new cases are explored (see CONTRIBUTING.md), and "random"
 * draws a new one for every property.
 */
import fc from 'fast-check';

export const DEFAULT_SEED = 20261230;

const asked = process.env['WARM_PREFIX_FC_SEED'] ?? '';
if (asked !== 'random') {
  const seed = asked === '' ? DEFAULT_SEED : Number(asked);
  if (!Number.isInteger(seed)) {
    throw new Error(`WARM_PREFIX_FC_SEED must be an integer or "random", got "${asked}"`);
  }
  fc.configureGlobal({ seed });
}
