# Contributing

Bug reports, profiles and patches are welcome. The project is small and tries to stay exact, so
a few rules apply.

## Setup

```bash
git clone https://github.com/raj200501/warm-prefix.git
cd warm-prefix
npm install
```

Node 20 or later. `npm install` builds `dist/`.

## Before sending a change

```bash
npm run lint
npm run typecheck
npm test
npm run bench:smoke
```

All four run in CI on Node 20 and 22. `npm test` rebuilds `dist/` for the end-to-end tests.

The property tests take their budgets from two environment variables: `WARM_PREFIX_FC_RUNS`
is the number of cases per property in the ledger and folding tests (default 2,000), and
`WARM_PREFIX_FC_SCALE` multiplies the budgets of the scheduler, policy, estimator, break-even
and keep-alive properties (default 1). Before a release, and after a change to the cache
rules, the scheduler or a closed form, run the suite with more cases:

```bash
WARM_PREFIX_FC_RUNS=20000 WARM_PREFIX_FC_SCALE=5 npm test
```

That takes about 45 seconds on four cores, against 15 for the default budgets. CI runs it on
every push as a second job, with a time limit.

Every property of a run draws its cases from one seed. The default seed is fixed
(`test/setup.ts`), so `npm test` checks the same cases on every machine and a first run cannot
fail on a case CI has not seen. New cases come from other seeds: the second CI job uses its run
number, and a sweep over many seeds is a loop.

```bash
for seed in $(seq 1 300); do
  WARM_PREFIX_FC_SEED=$seed timeout 600 npx vitest run || break
done
```

`WARM_PREFIX_FC_SEED=random` draws a new seed for every property, as fast-check does by itself.

Rare cases matter here. The session in `test/fixtures/policy-equal-read-price.json`, on which
the break-even search once did not end, turned up once in 360,000 random sessions of the
policy property. A failing property prints its seed and path; add the case it found as a
test of its own, with the input written out, so that it no longer depends on a seed.

`npm ci` and `npm install` work from the committed lockfile as they are. When a development
dependency changes, regenerate the lockfile with `npm install --legacy-peer-deps`: the resolver
of npm 10.9 stops with an internal error on the optional peer dependencies of the test runner.
`npm audit` should report nothing before a change is sent.

## Rules of the house

- No runtime dependencies. Development dependencies need a reason.
- Money is an integer number of picodollars. Fractions apply to token counts, never to money.
- A cache rule lives in one place (`src/cache.ts`, priced in `quoteTurn` in `src/ledger.ts`).
  A change to a rule comes with the matching change in `test/reference.ts`, the second
  implementation the property tests compare against, and with a line in `docs/DESIGN.md`.
- A bug fix starts with a test that fails without it.
- Closed forms are tested against the simulator; the scheduler is tested against brute force.
- A shortcut in the simulator or the scheduler (entry folding, state reduction) is tested
  against the same code without it or against brute force. A new one comes with a hand-built
  session for each condition of its rule, in which dropping the condition changes a result.
- No number goes into the README unless a command in this repository prints it. State the
  command, and for experiments the date and the machine. Results that are weak or unexpected
  are reported as they are.
- Synthetic data is labelled synthetic wherever it appears.
- Fixtures and examples are ordinary software-engineering agent sessions. The subject of this
  project is pricing, caching and scheduling.

## Profiles

A new provider profile is a JSON file in `profiles/` (see "Adding a provider profile" in the
README). A recorded price sheet needs an `asOf` date, `"synthetic": false` and the URLs it was
read from in `sources`, and its id ends with the date. Please include the output of
`warm-prefix reconcile` on a short recorded session if you have one; that is the evidence that
the cache rules in the profile match what the provider bills.

If `reconcile` reports differences under a shipped profile, open an issue with its output and
the date. Provider rules change, and a dated profile that no longer matches should be replaced
by a new dated profile, not edited.

## Experiments

`npx warm-prefix bench` regenerates `bench/results/`. Commit regenerated results together with
the change that caused them to move, and update the tables in the README from them.
