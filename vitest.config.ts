import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // One fast-check seed per run, fixed unless WARM_PREFIX_FC_SEED is set.
    setupFiles: ['test/setup.ts'],
    testTimeout: 120_000,
  },
});
