#!/usr/bin/env node
/**
 * A mock agent harness that decides, while it runs, which model gets the next request and
 * which caches are worth keeping alive, then checks its own bill against a replay of the
 * trace it wrote. Offline and deterministic: the "model" is a script, and the "provider" is
 * a small emulation of explicit prompt caching written in this file, independent of the
 * cache state machine in the library. Prices are the synthetic profile "generic-explicit".
 *
 *   npm install          (builds dist/)
 *   npm run harness      (add "-- --out trace.jsonl" to keep the trace)
 *
 * The session is an ordinary coding task: move a service's configuration loader from YAML to
 * TOML. Steps that need judgement are marked tier 3 and may only run on the large model;
 * mechanical steps (read a file, apply an edit, run the tests) are tier 2.
 */
import { writeFileSync } from 'node:fs';

let wp;
try {
  wp = await import('../dist/index.js');
} catch {
  console.error('dist/ is missing: run "npm install" (or "npm run build") first.');
  process.exit(1);
}

const profile = wp.loadProfile('generic-explicit');
const TTL = wp.lifetimeTtl(profile, profile.cache.defaultLifetime);
const LIFETIME = profile.cache.defaultLifetime;
const usd = (pico) => wp.formatUsd(pico, 4);
const num = (n) => n.toLocaleString('en-US');
const plural = (n, word) => `${String(n)} ${word}${n === 1 ? '' : 's'}`;
const clock = (ms) =>
  `${String(Math.floor(ms / 60_000))}m${String(Math.floor((ms % 60_000) / 1000)).padStart(2, '0')}s`;

/* ------------------------------------------------------------------ the scripted task */

// label, minimum tier, tokens of the tool result or user message that precedes the request,
// output tokens, and what the harness waited for before sending it.
const step = (label, tier, add, out, waitMs = 2_500, waitFor = 'tool') => ({
  label,
  tier,
  add,
  out,
  waitMs,
  waitFor,
});
const TESTS = 380_000; // the project's test suite takes 6m20s; the harness knows from earlier runs
const reads = [
  'src/config/loader.py',
  'src/config/schema.py',
  'src/config/defaults.yaml',
  'src/service/app.py',
  'src/service/cli.py',
  'tests/test_loader.py',
  'tests/test_cli.py',
  'docs/configuration.md',
];
const readSizes = [2_400, 3_100, 1_800, 4_200, 2_700, 3_600, 2_200, 2_900];
const edits = [
  'src/config/loader.py',
  'src/config/schema.py',
  'src/config/defaults.toml',
  'src/service/app.py',
  'src/service/cli.py',
  'tests/test_loader.py',
  'tests/test_cli.py',
  'tests/fixtures/full.toml',
  'tests/fixtures/minimal.toml',
  'docs/configuration.md',
  'pyproject.toml',
  'scripts/migrate_config.py',
];
const editSizes = [900, 1_300, 700, 1_600, 1_100, 800, 1_400, 1_000, 1_200, 900, 1_500, 1_000];
const patchSizes = [800, 950, 600, 1_100, 850, 650, 1_000, 750, 900, 700, 1_050, 800];
const SCRIPT = [
  step('plan the migration', 3, 700, 900, 0, 'user'),
  ...reads.map((f, i) => step(`read ${f}`, 2, readSizes[i], 140, 1_500)),
  step('choose the TOML layout', 3, 300, 1_500),
  ...edits.map((f, i) => step(`edit ${f}`, 2, editSizes[i], patchSizes[i])),
  step('read the test log', 2, 3_800, 180, TESTS),
  step('diagnose two failing tests', 3, 100, 1_100, 1_000),
  step('fix src/config/loader.py', 2, 1_100, 700),
  step('fix tests/test_loader.py', 2, 900, 600),
  step('read the test log', 2, 1_400, 120, TESTS),
  step('review and report to the user', 3, 100, 1_300, 1_000),
  step('user: also update the README example', 3, 250, 600, 12 * 60_000, 'user'),
  step('edit README.md', 2, 700, 500),
  step('run the docs check', 2, 500, 150, 8_000),
  step('report to the user', 3, 80, 400, 1_000),
  step('user: add a changelog entry', 3, 180, 500, 95 * 60_000, 'user'),
  step('edit CHANGELOG.md', 2, 400, 250),
  step('report to the user', 3, 60, 200, 1_000),
];
const latency = (out) => 1_500 + 12 * out; // how long the mock model takes to answer
// One row per request, 88 columns at most; the routing decision goes on a line of its own.
const cells = (k, time, label, model, read, write, cost, note) =>
  `${String(k).padStart(2)}  ${time.padStart(7)}  ${label.padEnd(36)}  ${model.padEnd(10)}  ${read.padStart(7)}  ${write.padStart(7)}  ${cost.padStart(7)}`.trimEnd() +
  (note === '' ? '' : `\n      ${note}`);

/* ------------------------------------------------------------- the mock provider */

/**
 * Explicit prompt caching as a provider would bill it, written from the rules in
 * docs/DESIGN.md (R1 to R6) without using the library: per model, a map from a prompt
 * prefix to its expiry.
 */
class MockProvider {
  constructor(cache) {
    this.cache = cache;
    this.caches = new Map();
  }

  /** One request. Returns the usage a provider would report. */
  send(model, prompt, atMs, outputTokens) {
    const min = model.minCacheableTokens ?? this.cache.minCacheableTokens;
    const keys = [];
    const tokens = [];
    let chain = '';
    let total = 0;
    for (const s of prompt) {
      chain += `${s.kind}\u0000${s.hash}\u0001`;
      total += s.tokens;
      keys.push(chain);
      tokens.push(total);
    }
    if (total < min)
      return { inputTokens: total, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens };
    if (!this.caches.has(model.id)) this.caches.set(model.id, new Map());
    const entries = this.caches.get(model.id);
    for (const [key, expiry] of entries) if (expiry <= atMs) entries.delete(key); // R1
    let hit = keys.length - 1;
    while (hit >= 0 && !entries.has(keys[hit])) hit--; // R4: the deepest live prefix
    const read = hit >= 0 ? tokens[hit] : 0;
    for (let i = 0; i <= hit; i++) {
      if (entries.has(keys[i])) entries.set(keys[i], atMs + TTL); // R6: a read restarts lifetimes
    }
    let stable = 0;
    while (
      stable < prompt.length &&
      (prompt[stable].kind === 'system' || prompt[stable].kind === 'tools')
    )
      stable++;
    for (const i of [stable - 1, keys.length - 1]) {
      // R3: breakpoints at the stable boundary and at the tail
      if (i >= 0 && tokens[i] >= min && !entries.has(keys[i])) entries.set(keys[i], atMs + TTL);
    }
    return { inputTokens: 0, cacheWriteTokens: total - read, cacheReadTokens: read, outputTokens };
  }
}

/* ------------------------------------------------------------------- the harness */

const provider = new MockProvider(profile.cache);
const models = [...profile.models].sort((a, b) => b.tier - a.tier);
const rates = new Map(models.map((m) => [m.id, wp.ratesOf(m, profile.cache)]));
const price = (model, u) =>
  [
    wp.tokenCost(u.inputTokens, model.input),
    wp.tokenCost(u.cacheWriteTokens, model.cacheWrite[LIFETIME]),
    wp.tokenCost(u.cacheReadTokens, model.cacheRead),
    wp.tokenCost(u.outputTokens, model.output),
  ].reduce(wp.addCost, 0);

const session = {
  schema: wp.TRACE_SCHEMA,
  id: 'harness-config-migration',
  meta: { synthetic: true, source: 'examples/harness.mjs' },
  turns: [],
  keepAlives: [],
};
const prompt = [
  { kind: 'system', tokens: 6_000, hash: 'system-prompt' },
  { kind: 'tools', tokens: 5_500, hash: 'tool-definitions' },
];
const promptTokens = (blocks = prompt.length) =>
  prompt.slice(0, blocks).reduce((n, s) => n + s.tokens, 0);

// What the harness believes is cached: per model, how much of the prompt its last request
// covered and when that expires. The session only appends, so this is all it needs.
const belief = new Map(models.map((m) => [m.id, { blocks: 0, expiresAt: -1 }]));
const warmTokens = (id, atMs) =>
  belief.get(id).expiresAt > atMs ? promptTokens(belief.get(id).blocks) : 0;
// Pings the harness has decided to send, per model, as absolute times.
const scheduled = new Map(models.map((m) => [m.id, []]));
const turnCosts = [];
const pingCosts = [];
const rows = [];
let now = 0;
let current = models[0];

function sendPing(model, atMs, why) {
  const b = belief.get(model.id);
  if (b.expiresAt <= atMs) return; // nothing left to keep alive: not sent
  const usage = provider.send(model, prompt.slice(0, b.blocks), atMs, 1);
  const cost = price(model, usage);
  b.expiresAt = atMs + TTL;
  pingCosts.push(cost);
  session.keepAlives.push({ afterTurn: session.turns.length - 1, atMs, model: model.id });
  rows.push(
    `      ping ${model.id} at ${clock(atMs)}: read ${num(usage.cacheReadTokens)}, ${usd(cost)} (${why.get(model.id)})`,
  );
}

const reasons = new Map();
/** Lets time pass until `t`, sending the pings that fall due on the way, oldest first. */
function advanceTo(t) {
  for (;;) {
    let next;
    for (const m of models) {
      const at = scheduled.get(m.id)[0];
      if (at !== undefined && at < t && (next === undefined || at < next.at))
        next = { model: m, at };
    }
    if (next === undefined) break;
    scheduled.get(next.model.id).shift();
    sendPing(next.model, next.at, reasons);
  }
  now = t;
}

/** Asks keepAlivePlan about one model's cache and schedules what it answers. */
function planKeepAlive(model, gapModel, reason) {
  const b = belief.get(model.id);
  const lastRequest = b.expiresAt - TTL;
  const plan = wp.keepAlivePlan(
    { rates: rates.get(model.id), warmTokens: promptTokens(b.blocks), ttlMs: TTL },
    gapModel,
  );
  scheduled.set(
    model.id,
    plan.scheduleMs.map((ms) => lastRequest + ms),
  );
  reasons.set(model.id, reason);
  return plan;
}

// The harness's plan: from step k, how many mechanical steps follow before judgement is
// needed again, and how long they will take. A real harness estimates these from its task
// list; this mock reads them from the script.
function batchFrom(k) {
  let n = 0;
  let durationMs = 0;
  while (
    k + n < SCRIPT.length &&
    SCRIPT[k + n].tier < 3 &&
    (n === 0 || SCRIPT[k + n].waitFor === 'tool')
  ) {
    if (n > 0) durationMs += SCRIPT[k + n].waitMs;
    durationMs += latency(SCRIPT[k + n].out);
    n++;
  }
  const after = SCRIPT[k + n];
  const returns = after !== undefined && after.waitFor === 'tool';
  if (returns) durationMs += after.waitMs;
  const turns = SCRIPT.slice(k, k + n);
  return {
    turns: n,
    durationMs,
    returns,
    growthPerTurn: turns.reduce((s, x) => s + x.add + x.out, 0) / Math.max(1, n),
    outputPerTurn: turns.reduce((s, x) => s + x.out, 0) / Math.max(1, n),
  };
}

SCRIPT.forEach((s, k) => {
  // 1. Wait for the tool or the user. The harness knows how long its tools take; it does not
  //    know when the user comes back.
  if (k > 0) {
    if (s.waitFor === 'user') {
      const plan = planKeepAlive(current, { kind: 'unknown' }, 'user is away');
      rows.push(
        `      user is away: ${plan.rule}, at most ${String(plan.pings)} pings (at worst ${plan.competitiveRatio.toFixed(2)}x the optimum)`,
      );
    } else if (s.waitMs >= TTL - latency(SCRIPT[k - 1].out)) {
      planKeepAlive(
        current,
        { kind: 'fixed', gapMs: latency(SCRIPT[k - 1].out) + s.waitMs },
        `tool runs ${clock(s.waitMs)}`,
      );
    }
    const sentBefore = pingCosts.length;
    advanceTo(now + s.waitMs);
    if (s.waitFor === 'user') {
      scheduled.set(current.id, []);
      const spent = pingCosts.slice(sentBefore).reduce(wp.addCost, 0);
      const alive = belief.get(current.id).expiresAt > now;
      rows.push(
        `      user is back after ${clock(s.waitMs)}: ${plural(pingCosts.length - sentBefore, 'ping')} (${usd(spent)}), ` +
          (alive ? 'the cache is still warm' : 'the cache has expired'),
      );
    }
  }
  prompt.push({
    kind: s.waitFor === 'user' ? 'user' : 'tool_result',
    tokens: s.add,
    hash: `in-${String(k)}`,
  });

  // 2. Choose the model. With one model allowed there is nothing to decide; otherwise ask
  //    shouldSwitch whether moving pays for itself over the steps the plan can see.
  const allowed = models.filter((m) => m.tier >= s.tier);
  let note = '';
  if (!allowed.includes(current)) {
    current = allowed[allowed.length - 1];
    note = 'needs judgement';
  } else if (allowed.length > 1) {
    const batch = batchFrom(k);
    for (const candidate of allowed) {
      if (candidate === current) continue;
      // If the plan comes back to this model, its cache can be kept alive meanwhile: ask what
      // that costs and count it against the switch.
      const b = belief.get(current.id);
      const away = { kind: 'fixed', gapMs: now + batch.durationMs - (b.expiresAt - TTL) };
      const keep =
        batch.returns && b.expiresAt > now
          ? wp.keepAlivePlan(
              { rates: rates.get(current.id), warmTokens: promptTokens(b.blocks), ttlMs: TTL },
              away,
            )
          : undefined;
      const survives = keep !== undefined && (keep.pings > 0 || away.gapMs < TTL);
      const decision = wp.shouldSwitch(
        {
          promptTokens: promptTokens(),
          growthPerTurn: batch.growthPerTurn,
          outputPerTurn: batch.outputPerTurn,
          current: { rates: rates.get(current.id), warmTokens: warmTokens(current.id, now) },
        },
        { rates: rates.get(candidate.id), warmTokens: warmTokens(candidate.id, now) },
        {
          remainingTurns: batch.turns,
          returnProbability: batch.returns ? 1 : 0,
          cacheSurvives: survives ? 1 : 0,
        },
      );
      const pings = survives ? keep.pings * keep.pingCost : 0;
      if (decision.savings > pings) {
        note = `switch: saves ${usd(Math.round(decision.savings - pings))} over ${plural(batch.turns, 'turn')}`;
        if (survives && keep.pings > 0) {
          planKeepAlive(current, away, `for the return from ${candidate.id}`);
          note += `; ${plural(keep.pings, 'ping')} to keep ${current.id} warm`;
        }
        current = candidate;
        break;
      }
      note = `stay: ${candidate.id} would cost ${usd(Math.round(pings - decision.savings))} more over ${plural(batch.turns, 'turn')}`;
    }
  }

  // 3. Send the request, pay for it, remember what is cached now.
  scheduled.set(current.id, []);
  const usage = provider.send(current, prompt, now, s.out);
  const cost = price(current, usage);
  turnCosts.push(cost);
  belief.set(current.id, { blocks: prompt.length, expiresAt: now + TTL });
  session.turns.push({
    startMs: now,
    endMs: now + latency(s.out),
    model: current.id,
    keep: session.turns.length === 0 ? 0 : prompt.length - 2,
    append: session.turns.length === 0 ? [...prompt] : prompt.slice(-2),
    outputTokens: s.out,
    minTier: s.tier,
    usage,
  });
  rows.push(
    cells(
      k,
      clock(now),
      s.label,
      current.id,
      num(usage.cacheReadTokens),
      num(usage.cacheWriteTokens),
      usd(cost),
      note,
    ),
  );
  advanceTo(now + latency(s.out));
  prompt.push({ kind: 'assistant', tokens: s.out, hash: `out-${String(k)}` });
});

/* --------------------------------------------------------------- check and compare */

console.log(
  'Mock harness run. Synthetic session, simulated provider, profile "generic-explicit".\n',
);
console.log(cells('#', 'time', 'step', 'model', 'read', 'write', 'cost', ''));
console.log('      (under a step: the routing decision for it, then the pings sent after it)');
for (const r of rows) console.log(r);

const live = [...turnCosts, ...pingCosts].reduce(wp.addCost, 0);
const text = wp.serializeTrace([session]);
const [recorded] = wp.parseTrace(text);
const ledger = wp.replay(recorded, profile);
const sameTurns = ledger.turns.every((t, i) => t.total === turnCosts[i]);
const samePings =
  ledger.keepAlives.length === pingCosts.length &&
  ledger.keepAlives.every((p, i) => p.total === pingCosts[i]);
const check = wp.reconcile(recorded, profile);
const noPings = { ...recorded };
delete noPings.keepAlives;
const best = wp.optimalSchedule(noPings, profile);
const line = (label, value, remark) =>
  console.log(`${label.padEnd(40)} ${value.padStart(9)}  ${remark}`.trimEnd());

console.log('');
line(
  'live bill (provider usage x price sheet)',
  usd(live),
  `${String(turnCosts.length)} requests, ${String(pingCosts.length)} pings (${usd(pingCosts.reduce(wp.addCost, 0))})`,
);
line(
  'replay of the trace this run wrote',
  usd(ledger.totals.total),
  sameTurns && samePings && ledger.totals.total === live
    ? 'identical on every request and ping'
    : 'DIFFERS from the live bill',
);
line(
  'reconcile against the reported usage',
  `${String(check.matched)}/${String(check.compared)}`,
  'turns match',
);
line('same routing without keep-alive pings', usd(wp.replay(noPings, profile).totals.total), '');
line(
  'every turn on syn-large, no pings',
  usd(
    wp.reprice(
      noPings,
      noPings.turns.map(() => 'syn-large'),
      profile,
    ).totals.total,
  ),
  '',
);
line(
  'hindsight optimum over models, no pings',
  usd(best.total),
  `${String(best.ledger.switches)} switches`,
);

const out = process.argv.indexOf('--out');
if (out !== -1 && process.argv[out + 1] !== undefined) {
  writeFileSync(process.argv[out + 1], text);
  console.log(`\nwrote ${process.argv[out + 1]}`);
}
if (!(sameTurns && samePings && ledger.totals.total === live && check.matched === check.compared))
  process.exit(1);
