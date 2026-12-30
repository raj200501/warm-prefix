#!/usr/bin/env node
/**
 * Offline tour of warm-prefix on one synthetic agent session: no network, no API keys.
 * Everything printed is a simulation under the synthetic profile "generic-explicit".
 *
 *   npm install     (builds dist/)
 *   npm run demo
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

const started = performance.now();
let wp;
try {
  wp = await import('../dist/index.js');
} catch {
  console.error('dist/ is missing: run "npm install" (or "npm run build") first.');
  process.exit(1);
}

const usd = (pico, digits = 4) => wp.formatUsd(Math.round(pico), digits);
const heading = (text) => console.log(`\n== ${text}`);
const row = (cells, widths) =>
  console.log(
    cells
      .map((c, i) => (i === 0 ? String(c).padEnd(widths[i]) : String(c).padStart(widths[i])))
      .join('  '),
  );

const profile = wp.loadProfile('generic-explicit');
const large = wp.findModel(profile, 'syn-large');
const medium = wp.findModel(profile, 'syn-medium');
const small = wp.findModel(profile, 'syn-small');

heading('1. A synthetic session (seed 7): a long implementation task recorded on one model');
const [session] = wp.synthesize({ scenario: 'implementation', seed: 7 });
const prompts = wp.expandPrompts(session.turns).map((p) => p.reduce((n, s) => n + s.tokens, 0));
const tiers = [1, 2, 3].map((t) => session.turns.filter((x) => x.minTier === t).length);
const hours = (session.turns.at(-1).endMs - session.turns[0].startMs) / 3_600_000;
console.log(
  `${session.turns.length} requests over ${hours.toFixed(1)} h, ` +
    `prompt up to ${Math.max(...prompts).toLocaleString('en-US')} tokens, ` +
    `${session.turns.filter((t) => t.compaction).length} compactions`,
);
console.log(`turns that need tier 1 / 2 / 3: ${tiers.join(' / ')}`);

heading('2. Replay: what the session cost as recorded');
const recorded = wp.replay(session, profile);
const t = recorded.totals;
const read = recorded.turns.reduce((n, x) => n + x.cacheReadTokens, 0);
const sent = prompts.reduce((a, b) => a + b, 0);
console.log(
  `total ${usd(t.total)}: cache writes ${usd(t.cacheWrite)}, cache reads ${usd(t.cacheRead)}, ` +
    `uncached input ${usd(t.input)}, output ${usd(t.output)}`,
);
console.log(`${((100 * read) / sent).toFixed(1)}% of prompt tokens were read from cache`);

heading('3. Other schedules for the same turns (token counts held fixed)');
const best = wp.optimalSchedule(session, profile);
const corpus = wp.synthesize({ scenario: 'implementation', seed: 1007, sessions: 8 });
const curve = wp.fitSurvival(corpus, [1, 2, 3]);
const policies = [
  wp.alwaysFrontier,
  wp.cacheBlind,
  wp.compactionOnly,
  wp.breakEvenPolicy(),
  wp.breakEvenSurvivalPolicy(curve),
  wp.breakEvenBayesPolicy(),
];
const widths = [26, 10, 14, 9];
row(['schedule', 'cost', 'cost / optimum', 'switches'], widths);
row(['hindsight optimum', usd(best.total), '1.000', best.ledger.switches], widths);
for (const policy of policies) {
  const r = wp.regret(session, policy, profile);
  row([`policy ${r.policy}`, usd(r.cost), r.ratio.toFixed(3), r.switches], widths);
}
console.log(
  `(optimum found by exact search: ${best.stats.transitions} transitions, ` +
    `at most ${best.stats.peakStates} states per turn)`,
);

heading('4. One decision in detail: hand turn 40 to the medium model and come back later?');
const index = 40;
const state = {
  promptTokens: prompts[index],
  growthPerTurn: 1_500,
  outputPerTurn: 500,
  current: {
    rates: wp.ratesOf(large, profile.cache),
    warmTokens: recorded.turns[index].cacheReadTokens,
  },
};
const candidate = { rates: wp.ratesOf(medium, profile.cache), warmTokens: 0 };
console.log(
  `prompt ${state.promptTokens.toLocaleString('en-US')} tokens, ` +
    `${state.current.warmTokens.toLocaleString('en-US')} of them cached on the large model`,
);
row(['turns away', 'stay', 'switch, cache kept', 'switch, cache lost'], [10, 9, 20, 20]);
for (const remainingTurns of [1, 2, 5, 20]) {
  const kept = wp.shouldSwitch(state, candidate, {
    remainingTurns,
    returnProbability: 1,
    cacheSurvives: 1,
  });
  const lost = wp.shouldSwitch(state, candidate, { remainingTurns, returnProbability: 1 });
  const verdict = (d) => `${usd(d.switchCost)} ${d.switch ? '(switch)' : '(stay)  '}`;
  row([remainingTurns, usd(kept.stayCost), verdict(kept), verdict(lost)], [10, 9, 20, 20]);
}
console.log(
  '("cache kept": back within the 5-minute lifetime; "cache lost": the large model re-writes its prefix)',
);

heading('5. Break-even points (closed forms; the tests check them against the simulator)');
const compaction = wp.compactionBreakEven({
  rates: wp.ratesOf(large, profile.cache),
  promptTokens: 120_000,
  stableTokens: 3_000,
  summaryTokens: 4_000,
  instructionTokens: 300,
});
console.log(
  `compacting a 120,000-token prompt to a 4,000-token summary costs ${usd(compaction.oneTimeCost)} ` +
    `once and saves ${usd(compaction.savingPerTurn)} per turn: it pays from turn ${compaction.turns}`,
);
const spawn = wp.breakEven({
  kind: 'fork-spec',
  state: {
    parent: wp.ratesOf(large, profile.cache),
    child: wp.ratesOf(small, profile.cache),
    parentPromptTokens: 90_000,
    taskTokens: 300,
    specTokens: 2_500,
    childSystemTokens: 3_000,
    childSystemWarm: false,
    growthPerTurn: 1_500,
    outputPerTurn: 300,
  },
});
console.log(
  `a worker on the small model with a 2,500-token brief is cheaper than a fork of a ` +
    `90,000-token parent from worker turn ${spawn.turns}`,
);

heading('6. Keep-alive: the user steps away with 100,000 tokens cached (5-minute lifetime)');
const idle = { rates: wp.ratesOf(large, profile.cache), warmTokens: 100_000, ttlMs: 300_000 };
const known = wp.keepAlivePlan(idle, { kind: 'fixed', gapMs: 20 * 60_000 });
const unknown = wp.keepAlivePlan(idle, { kind: 'unknown' });
const bayes = wp.keepAlivePlan(idle, { kind: 'lognormal', medianMs: 240_000, sigma: 1.2 });
console.log(`one ping ${usd(known.pingCost)}, one miss ${usd(known.missCost)}`);
console.log(
  `gap known to be 20 min: ${known.pings} pings, ${usd(known.expectedCost)} instead of ${usd(known.missCost)}`,
);
console.log(
  `gap unknown: ping at most ${unknown.pings} times, then let it expire; ` +
    `at most ${unknown.competitiveRatio.toFixed(3)} x the hindsight cost for any gap`,
);
console.log(
  `gap log-normal with a 4 min median: ping at most ${bayes.pings} times, expected cost ${usd(bayes.expectedCost)}`,
);

heading('7. HTML report');
const html = wp.renderReport({
  title: `warm-prefix demo: ${session.id}`,
  ledger: recorded,
  alternative: { label: 'hindsight optimum', ledger: best.ledger },
  comparisons: [{ label: 'hindsight optimum', total: best.total, switches: best.ledger.switches }],
  models: profile.models.map((m) => m.id),
});
const out = join(mkdtempSync(join(tmpdir(), 'warm-prefix-demo-')), 'report.html');
writeFileSync(out, html);
console.log(`wrote ${out} (${(html.length / 1024).toFixed(0)} KB, no external assets)`);

console.log(`\ndone in ${((performance.now() - started) / 1_000).toFixed(1)} s`);
