# warm-prefix

Cache-exact cost accounting for model routing in long agent sessions. A prompt cache belongs
to one model, so a session that moves to a cheaper model pays to write its whole prompt again.
warm-prefix replays a recorded session against a provider's prompt-cache rules, prices any
other assignment of models to turns under the same rules, and computes the cheapest assignment
in hindsight so that routing policies can be measured against it.

One decision, on a synthetic price sheet: a session with a 100,000-token prompt, 98,000 tokens
of it cached, can move to a model that costs one fifth as much per token.

```bash
npx warm-prefix breakeven switch --from syn-large --to syn-medium \
  --prompt 100000 --growth 2000 --output 500
```

```text
profile generic-explicit (as of 2026-12-30); costs are for the turns after the decision
switching syn-large -> syn-medium with a 100000-token prompt (98000 warm on syn-large, 0
  on syn-medium): cheaper from turn 2 (closed-form)

turns  stay on syn-large  move to syn-medium  cheaper
-----  -----------------  ------------------  ----------
    1          $0.074000           $0.127500  syn-large
    2          $0.149000           $0.142500  syn-medium
    5          $0.380000           $0.188700  syn-medium
   10          $0.785000           $0.269700  syn-medium
   20          $1.670000           $0.446700  syn-medium
   50          $4.925000           $1.097700  syn-medium
```

The cheaper model costs 1.72 times as much for the next turn and is ahead from the second turn
on, if the session stays on it. [Experiments](#experiments) measures what this does to routing
policies on synthetic sessions, with the full tables in
[bench/results](bench/results/README.md): always using the largest model costs 1.68 to 3.70
times the hindsight optimum under the `generic-explicit` profile, and routing that ignores the
cache 1.04 to 1.07 times.

![Cost of six routing policies relative to the hindsight optimum, on three kinds of synthetic session](docs/figures/regret.svg)

`npm run figure` draws this from `bench/results/E2.json`, and a test fails when the figure no
longer matches those results.

TypeScript, ESM, Node 20 or later, no runtime dependencies. Everything runs offline; no API
key is needed and no request is ever sent to a provider.

## The problem

Prompt caches are per model: a prefix cached on one model is not cached on any other. A long
agent session resends its whole prompt on every turn and pays the cached-read price for it
only while it stays on the model that cached it; the first request on another model writes the
whole prompt again, and so does the first request back once the original entry has expired. A
router that compares list prices per token and ignores this can raise the bill it was meant to
lower.

One decision, priced under the synthetic `generic-explicit` profile (large model: $5.00 input,
$6.25 cache write, $0.50 cached read, $25.00 output per million tokens; the medium model costs
one fifth of each). The session has a 100,000-token prompt, 98,000 tokens of it cached on the
large model, and the next turn adds 2,000 tokens and produces 500:

| next turn on              | billed                                | cost    |
| ------------------------- | ------------------------------------- | ------- |
| the large model (stay)    | 98,000 read + 2,000 written + 500 out | $0.0740 |
| the medium model (switch) | 100,000 written + 500 out             | $0.1275 |

The model that is five times cheaper per token costs 1.72 times as much for this turn. The
switch pays for itself only if the session then stays on the medium model: two turns cost
$0.1425 there against $0.1490 on the large model. If the session returns to the large model
after its 5-minute cache lifetime has run out, it pays a further $0.5750, the difference
between writing and reading 100,000 tokens.

The table at the top of this page is the same decision over longer horizons. The $0.5750 is
the miss that `keepalive` weighs against the price of keeping the entry alive:

```bash
npx warm-prefix keepalive --model syn-large --warm 100000
```

Two posts describe the same effect from the harness side:
[Why model routing must be in the harness](https://factory.com/news/model-routing-belongs-in-the-harness)
(Factory, August 2026) and [Devin Fusion](https://cognition.com/blog/devin-fusion) (Cognition,
June 2026). This repository does not restate their numbers; it provides the accounting to
compute such numbers for a given session and price sheet.

## How it works

```text
trace (JSONL)          provider profile (JSON)
  one line per           prices per model, cache mode,
  request: time,         lifetimes, minimum cacheable size,
  model, prompt          breakpoints, lookback
  as segments
        \                    /
         v                  v
   prefix tree  --->  cache state machine  --->  ledger: per turn, tokens read /
   (every prompt        (one entry list           written / uncached, cost in
    is a path)           per model)               integer picodollars
                               |
        +----------------------+-----------------------+
        v                      v                       v
   reprice: any other     optimalSchedule:        policies: decide turn by
   model per turn,        exact search over       turn with no knowledge of
   same rules             all assignments         the future; regret = cost
                                                  minus the optimum
```

The cache state machine, for one model and one prompt prefix:

```text
                 request on this model whose prompt starts with the prefix
                 billed: cache-write price for the prefix
   +--------+ -----------------------------------------------> +---------------------+
   |  COLD  |                                                   |  WARM               |
   |        | <----------------------------------------------- |  expires at t + ttl |
   +--------+   ttl passes with no request that reads it        +---------------------+
     ^    |     (session idle, or busy on another model)            |            ^
     |    |                                                         |            |
     +----+                                                         +------------+
   request on another model:                        request on this model before expiry:
   this entry is untouched; the other               billed the cached-read price for the
   model's own entry for the same                   prefix; the lifetime starts again;
   prefix starts COLD                               only what follows the prefix is
                                                    written
```

A prompt is a sequence of segments, so a session is a set of paths in a prefix tree and a
cache entry is a node with an expiry time. One request on model `m` at time `t`:

1. finds the deepest live entry of `m` that is a prefix of the prompt; those tokens are billed
   at the cached-read price;
2. bills the rest at the cache-write price of the chosen lifetime class (explicit breakpoints)
   or at the input price (automatic caching), and at the plain input price when the prompt is
   below the model's minimum cacheable size;
3. restarts the lifetime of every entry inside the prefix it read and leaves new entries at
   its breakpoints (explicit) or at the end of the prompt (automatic);
4. leaves the entries of every other model alone. They keep ageing.

A rewrite of the prompt (compaction, a rewind) keeps the entries on the shared prefix and
strands the rest. The rules are stated exactly, as R1 to R8, in
[docs/DESIGN.md](docs/DESIGN.md); a second, independent implementation in the tests replays
random sessions through both and requires identical tokens and costs on every turn.

On top of the ledger:

- `reprice` prices any other assignment of models to turns under stated assumptions.
- `optimalSchedule` finds the cheapest assignment in hindsight with an exact dynamic program
  whose state is the cache contents of every model. A property test checks it against brute
  force.
- Online policies (`always-frontier`, `cache-blind`, `compaction-only`, `break-even`,
  `break-even-survival`, `break-even-bayes`) decide one turn at a time behind one interface;
  `regret` is their cost minus the optimum. The last two estimate how many turns a cheaper
  model can keep the session: from a corpus, or from the session itself.
- `shouldSwitch` and `breakEven` answer one decision in closed form (switch, compaction, fork
  versus spec for a subagent), with a numeric fallback; each form is unit-tested against the
  simulator.
- `keepAlivePlan` decides whether to keep a cache entry alive across an idle gap: the offline
  optimum for a known gap, rent-or-buy with a worst-case bound for an unknown one, a randomized
  variant, the Bayes-optimal limit for a gap distribution, and the choice of lifetime class at
  write time. Derivations are in [docs/THEORY.md](docs/THEORY.md).

## Quickstart

```bash
git clone https://github.com/raj200501/warm-prefix.git
cd warm-prefix
npm install
npx warm-prefix replay examples/traces/detour.jsonl
```

`npm install` also builds `dist/`. The replay prints:

```text
session detour: 8 turns, 3 model switches
profile generic-explicit (as of 2026-12-30)
total $0.132887  =  input $0.0000 + cache write $0.1023 + cache read $0.0059 + output
      $0.0247

turn  model         prompt  fresh  write   read  out       cost  cumulative  ttl left
----  ------------  ------  -----  -----  -----  ---  ---------  ----------  --------
   0  syn-large      3,400      0  3,400      0  250  $0.027500     $0.0275  5.0m
   1  syn-large      4,550      0  1,150  3,400  300  $0.016388     $0.0439  5.0m
   2  syn-medium *   5,450      0  5,450      0  200  $0.007813     $0.0517  5.0m
   3  syn-large *    6,150      0  1,600  4,550  150  $0.016025     $0.0677  5.0m
   4  syn-large      7,300      0  7,300      0  100  $0.048125     $0.1159  5.0m
   5  syn-large      3,800      0    800  3,000  120  $0.009500     $0.1254  5.0m
   6  syn-medium *   4,620      0  4,620      0   80  $0.006175     $0.1315  5.0m
   7  syn-medium     5,100      0    480  4,620   60  $0.001362     $0.1329  5.0m

(* marks a model switch; "ttl left" is the remaining lifetime of the warm prefix after
 the turn)
assumptions:
  - Prices and cache rules are those of profile "generic-explicit" as of 2026-12-30
    (synthetic profile).
  - Prompt and output token counts are held at their recorded values; a different model
    is assumed to produce the same transcript.
  - A turn can only run on a model at or above its minimum tier.
  - Breakpoints: stable system/tools boundary, prompt tail, and the deepest live entry
    (so a warm prefix is always found).
```

Turn 2 is a detour to the medium model: it finds nothing cached there and writes all 5,450
tokens. Turn 3 is back on the large model inside the lifetime and reads 4,550. Turn 4 comes
after a long pause: the large model's entry has expired and all 7,300 tokens are written
again. Turn 5 follows a compaction and keeps only the 3,000-token stable prefix.

A generated session, the hindsight optimum and the online policies:

```bash
npx warm-prefix synth --scenario implementation --seed 7 --out session.jsonl
```

```bash
npx warm-prefix regret session.jsonl
```

```text
session implementation-7-0: 258 turns, profile generic-explicit (as of 2026-12-30)
hindsight optimum $6.402253

policy                     cost  cost / optimum      regret  switches
-------------------  ----------  --------------  ----------  --------
always-frontier      $25.984621           4.059  $19.582368         0
cache-blind           $6.642997           1.038   $0.240744        42
compaction-only      $16.132887           2.520   $9.730634        15
break-even            $7.908568           1.235   $1.506315        30
break-even-survival   $6.868932           1.073   $0.466679        31
break-even-bayes      $6.941118           1.084   $0.538865        30

break-even: horizon 8 turns, hysteresis 0.25. break-even-survival: run lengths fitted on
  1 session(s) of this file (in-sample; pass --corpus for a held-out fit).
  break-even-bayes: prior of 1 run of 8 turns, updated during the session; no corpus.
```

`npm run demo` walks through the same session with the library API in under a second and
writes an HTML report.

## Commands

| command                                     | what it does                                                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `replay <trace>`                            | price a recorded session turn by turn, keep-alive requests included                                             |
| `reconcile <trace>`                         | compare predicted token usage with the usage the provider reported, turn by turn; exit status 1 on a difference |
| `optimal <trace>`                           | cheapest model per turn in hindsight                                                                            |
| `regret <trace>`                            | cost of each online policy relative to the optimum                                                              |
| `breakeven <switch\|compaction\|fork-spec>` | turns until a switch, a compaction or a spec worker pays for itself                                             |
| `keepalive --model <m> --warm <tokens>`     | whether and how long to ping across an idle gap, and which lifetime class to write                              |
| `synth`                                     | generate synthetic sessions from a seed                                                                         |
| `import <log> --format <name>`              | convert a provider usage log to a trace (six formats, below)                                                    |
| `report <trace>`                            | self-contained HTML page: cost per turn and cache-state timeline                                                |
| `bench`                                     | regenerate the experiments below into `bench/results/`                                                          |
| `profiles`                                  | list the shipped provider profiles                                                                              |

Every command takes `--help`; the ones that read a trace take `--profile <id or path>`,
`--json` and `--alias from=to` (to map the model names in a trace onto a profile). Usage
errors exit with status 2, bad input with status 1 and a one-line message.

### From a provider log

A harness that only logs the usage object of each response can still be checked:

```bash
npx warm-prefix import test/fixtures/usage-messages.jsonl --format messages \
  --out trace.jsonl
```

```bash
npx warm-prefix reconcile trace.jsonl
```

```text
wrote trace.jsonl: 8 request(s) in 1 session(s); 3 entries without usage skipped, 1
  repeated or aggregate entries merged, 1 prompt rewrite(s) inferred
session fx-explicit against profile generic-explicit (as of 2026-12-30): 8 of 8 turns
  with reported usage match
```

Six formats are read: `messages` (separate cache write and read counts), `chat`
(chat-completions usage with cached prompt tokens), `responses` (input tokens with a cached
part), `converse` (camel-case counts with cache write and read), `generate`
(generateContent-style usage metadata) and `otel` (OpenTelemetry GenAI spans). A usage log
carries sizes, not content, so the prompt structure is reconstructed under four rules listed
in [docs/TRACE.md](docs/TRACE.md#importing-usage-logs). A trace written by the harness itself
is always better.

## Library

Pure functions over plain data. The package is not on the npm registry; to use it from another
project, run `npm pack` in a clone and install the resulting `warm-prefix-0.1.0.tgz` there.

```js
import { readFileSync } from 'node:fs';
import {
  breakEven,
  formatUsd,
  keepAlivePlan,
  loadProfile,
  optimalSchedule,
  parseTrace,
  ratesOf,
  regret,
  replay,
  reprice,
  shouldSwitch,
} from 'warm-prefix';

const profile = loadProfile('generic-explicit');
const [session] = parseTrace(readFileSync('examples/traces/detour.jsonl', 'utf8'));

// The cost as recorded, and under two other assignments of models to turns.
const recorded = replay(session, profile);
const allSmall = reprice(
  session,
  session.turns.map(() => 'syn-small'),
  profile,
);
const best = optimalSchedule(session, profile);
console.log(
  formatUsd(recorded.totals.total),
  formatUsd(allSmall.totals.total),
  formatUsd(best.total),
);
// $0.132887 $0.005644 $0.005644

// An online policy against the hindsight optimum.
console.log(regret(session, { kind: 'cache-blind' }, profile).ratio); // 1

// One routing decision, as a harness would ask it before sending a request.
const [large, medium] = profile.models.map((m) => ratesOf(m, profile.cache));
const state = {
  promptTokens: 100_000,
  growthPerTurn: 2_000,
  outputPerTurn: 500,
  current: { rates: large, warmTokens: 98_000 },
};
const candidate = { rates: medium, warmTokens: 0 };
console.log(shouldSwitch(state, candidate, { remainingTurns: 1 }).switch); // false
console.log(shouldSwitch(state, candidate, { remainingTurns: 5 }).switch); // true
console.log(breakEven({ kind: 'switch', state, candidate }).turns); // 2

// The user stepped away: keep the large model's 100,000 cached tokens alive?
const plan = keepAlivePlan(
  { rates: large, warmTokens: 100_000, ttlMs: 300_000 },
  { kind: 'unknown' },
);
console.log(plan.rule, plan.pings, plan.competitiveRatio); // rent-or-buy 10 1.954...
```

Costs are integers in picodollars (1e-12 USD); `formatUsd` prints them. `replay`, `reprice`,
`optimalSchedule`, `regret`, `shouldSwitch`, `keepAlivePlan` and `breakEven` take plain
objects and return plain objects; nothing reads the clock, the network or the environment.

### In a harness loop

`examples/harness.mjs` is a mock agent harness on a scripted coding task. Before each request
it asks `shouldSwitch` whether the steps it can see ahead pay for a move to the cheaper model;
when it leaves a model it will come back to, when a tool runs longer than the cache lifetime,
and when the user steps away, it asks `keepAlivePlan` which pings to send. The provider is a
small emulation of explicit caching inside the example, written from the rules without the
library. The harness sums what that provider bills, writes a trace with its pings, and replays
it:

```bash
npm run harness
```

```text
 #     time  step                                  model          read    write     cost
21    3m50s  edit scripts/migrate_config.py        syn-medium   59,620    2,050  $0.0125
      stay: syn-large would cost $0.2321 more over 2 turns
      ping syn-large at 5m47s: read 37,420, $0.0187 (for the return from syn-medium)
      ping syn-medium at 8m45s: read 61,670, $0.0062 (tool runs 6m20s)
22   10m21s  read the test log                     syn-medium   61,670    4,600  $0.0128
      stay: syn-large would cost $0.1960 more over 1 turn
23   10m26s  diagnose two failing tests            syn-large    37,420   29,130  $0.2283
      needs judgement
24   10m43s  fix src/config/loader.py              syn-medium   66,270    2,480  $0.0132
      switch: saves $0.0730 over 3 turns; 1 ping to keep syn-large warm
```

```text
live bill (provider usage x price sheet)   $2.2179  35 requests, 16 pings ($0.5214)
replay of the trace this run wrote         $2.2179  identical on every request and ping
reconcile against the reported usage         35/35  turns match
same routing without keep-alive pings      $2.8635
every turn on syn-large, no pings          $3.4857
hindsight optimum over models, no pings    $2.8116  6 switches
```

The replay prices all 35 requests and 16 pings exactly as the mock provider billed them; the
example exits with an error if it ever does not. In this session the pings matter more than the
routing: moving the mechanical steps to the medium model takes the bill from $3.4857 to
$2.8635, and keeping caches alive takes it to $2.2179, although the ten pings sent while the
user was away for 95 minutes ($0.3835) bought nothing. The run with pings is cheaper than the
hindsight optimum, because that optimum is a search over models only (see Limitations).

## Experiments

All eight experiments are simulations on synthetic sessions under the stated profiles and
assumptions. Nothing below was measured against a provider, and no number is a statement about
any real model. `bench/results/` holds the full tables with the setup of each experiment.

Generated on 2026-12-30 with Node v22.24.0 on linux x64, 4 x Intel(R) Xeon(R) Processor @
2.10GHz, 16 GB RAM; seed 1. Regenerate everything with `npx warm-prefix bench` (a little
over three minutes on that machine, most of it E6), or one experiment with
`npx warm-prefix bench --only E1`. E1 to E5 and E7 are deterministic: the same seed gives the
same tables. The timings in E6 and E8 depend on the machine.

### E1. When cache-blind routing costs more than not routing

`npx warm-prefix bench --only E1`. 30 synthetic implementation sessions of 200 turns, two
models, explicit breakpoints, 5-minute lifetime, writes at 1.25 x input. Values are total cost
divided by the cost of running every turn on the frontier model; above 1.0 means routing cost
more than not routing.

| price gap | read / input | cache-blind | break-even-survival | hindsight optimum |
| --------- | ------------ | ----------- | ------------------- | ----------------- |
| 1.5x      | 1.00         | 0.849       | 0.849               | 0.849             |
| 1.5x      | 0.25         | 0.981       | 0.979               | 0.941             |
| 1.5x      | 0.10         | 1.098       | 1.000               | 0.972             |
| 1.5x      | 0.05         | 1.174       | 1.000               | 0.973             |
| 2x        | 1.00         | 0.766       | 0.766               | 0.766             |
| 2x        | 0.25         | 0.889       | 0.892               | 0.865             |
| 2x        | 0.10         | 0.999       | 0.978               | 0.927             |
| 2x        | 0.05         | 1.070       | 1.000               | 0.948             |
| 3x        | 0.10         | 0.900       | 0.911               | 0.851             |
| 3x        | 0.05         | 0.966       | 0.938               | 0.889             |
| 5x        | 0.10         | 0.820       | 0.833               | 0.780             |
| 5x        | 0.05         | 0.882       | 0.890               | 0.822             |

Cache-blind routing crosses 1.0 at a cached-read price of 0.215 x input for a 1.5x price gap,
0.099 x for 2x and 0.031 x for 3x; at a 5x gap it stays below 1.0 at every read price tried.
At a read price of 0.10 x input and a 1.5x gap its cumulative cost is above all-frontier from
turn 30 on (1.025 there, 1.094 at turn 200). The cache-aware policy does not beat cache-blind
everywhere: at 3x and 5x with a read price of 0.10 x it is about one point worse (0.911
against 0.900, 0.833 against 0.820).

### E2. Regret of online policies

`npx warm-prefix bench --only E2`. Three scenario packs (60 interactive sessions with 1,149
turns, 20 implementation sessions with 3,985 turns, 6 missions with 68 worker sessions and
4,273 turns) under the three synthetic profiles. Values are total policy cost over total
hindsight-optimal cost.

| profile                     | scenario       | always-frontier | cache-blind | compaction-only | break-even | break-even-survival | break-even-bayes |
| --------------------------- | -------------- | --------------- | ----------- | --------------- | ---------- | ------------------- | ---------------- |
| generic-explicit (5x steps) | interactive    | 1.676           | 1.070       | 1.537           | 1.114      | 1.124               | 1.111            |
| generic-explicit            | implementation | 2.694           | 1.045       | 1.879           | 1.217      | 1.058               | 1.083            |
| generic-explicit            | mission        | 3.702           | 1.036       | 1.730           | 1.143      | 1.060               | 1.068            |
| generic-narrow (2x steps)   | interactive    | 1.224           | 1.139       | 1.190           | 1.117      | 1.143               | 1.122            |
| generic-narrow              | implementation | 1.584           | 1.090       | 1.308           | 1.217      | 1.081               | 1.134            |
| generic-narrow              | mission        | 1.884           | 1.074       | 1.250           | 1.164      | 1.106               | 1.093            |
| generic-automatic           | interactive    | 2.086           | 1.009       | 1.903           | 1.009      | 1.020               | 1.013            |
| generic-automatic           | implementation | 3.274           | 1.008       | 2.248           | 1.008      | 1.018               | 1.015            |
| generic-automatic           | mission        | 4.529           | 1.005       | 1.951           | 1.005      | 1.016               | 1.013            |

This is not the result the project set out to show. With a 5x price step between tiers,
cache-blind routing has the lowest regret of the online policies in every scenario, and the
three break-even policies are worse than it by 1 to 17 points. A likely reading: the cheaper
model wins so soon after a cold start that waiting for a break-even costs more than the cache
it protects. With 2x steps a break-even policy has the lowest regret in two of three
scenarios, by 1 to 2 points. Without a write premium (`generic-automatic`) cache-blind and
all three break-even policies are within 2.0% of the optimum. Single sessions are far from the
totals: the worst one is at 1.468 for cache-blind and 1.528 for break-even-survival on
`generic-explicit` interactive.

### E3. Keep-alive across idle gaps

`npx warm-prefix bench --only E3`. A 100,000-token prefix on `syn-large` with the 5-minute
lifetime: one ping costs $0.0500, one miss $0.5750. 50,000 gaps per distribution. Values are
mean cost per gap and, in parentheses, the saving against never pinging.

| gap distribution                | never ping | always ping      | rent-or-buy     | randomized      | Bayes           | hindsight |
| ------------------------------- | ---------- | ---------------- | --------------- | --------------- | --------------- | --------- |
| exponential, mean 2 min         | $0.0469    | $0.0047 (90.1%)  | $0.0047 (90.1%) | $0.0071 (84.9%) | $0.0047 (90.1%) | $0.0044   |
| exponential, mean 10 min        | $0.3478    | $0.0785 (77.4%)  | $0.0804 (76.9%) | $0.1202 (65.4%) | $0.0785 (77.4%) | $0.0776   |
| exponential, mean 60 min        | $0.5289    | $0.5841 (-10.4%) | $0.5610 (-6.1%) | $0.5504 (-4.1%) | $0.5289 (0.0%)  | $0.3567   |
| log-normal, median 4 min        | $0.2450    | $0.0611 (75.1%)  | $0.0633 (74.2%) | $0.0861 (64.9%) | $0.0606 (75.3%) | $0.0555   |
| Pareto, min 30 s, alpha 1.1     | $0.0455    | $0.0245 (46.2%)  | $0.0139 (69.5%) | $0.0170 (62.7%) | $0.0138 (69.7%) | $0.0109   |
| bimodal, 80% ~45 s, 20% ~40 min | $0.1166    | $0.0876 (24.9%)  | $0.1049 (10.1%) | $0.1196 (-2.5%) | $0.0876 (24.9%) | $0.0775   |

Rent-or-buy pings at most 10 times and is guaranteed to cost at most 1.954 x the hindsight
optimum for any gap; the randomized rule draws its limit from 0 to 11 and guarantees 1.542 x in
expectation. The worst sampled gaps reach exactly 1.954 and 1.542 and none exceeds them. The
guarantees are not free: when gaps are long (mean 60 minutes), every rule that pings loses to
never pinging, and the randomized rule is worse on average than rent-or-buy in five of the six
distributions even though its worst case is better. The Bayes rule is given the distribution.

### E4. Lifetime class at write time

`npx warm-prefix bench --only E4`. Same prefix; the request writes 2,000, 20,000 or 100,000
tokens at $6.25 per MTok (5-minute class) or $10.00 (1-hour class). Expected total = write now
plus the expected cost of the following gap under the best ping limit for that class.

| tokens written | gap distribution         | 5m class | 1h class | chosen | saving |
| -------------- | ------------------------ | -------- | -------- | ------ | ------ |
| 2,000          | exponential, mean 2 min  | $0.0172  | $0.0200  | 5m     | 14.1%  |
| 2,000          | exponential, mean 10 min | $0.0913  | $0.0201  | 1h     | 78.0%  |
| 2,000          | exponential, mean 60 min | $0.5415  | $0.0492  | 1h     | 90.9%  |
| 20,000         | exponential, mean 10 min | $0.2038  | $0.2001  | 1h     | 1.8%   |
| 20,000         | log-normal, median 4 min | $0.1862  | $0.2008  | 5m     | 7.3%   |
| 100,000        | exponential, mean 10 min | $0.7038  | $1.0001  | 5m     | 29.6%  |
| 100,000        | exponential, mean 60 min | $1.1540  | $1.0292  | 1h     | 10.8%  |

With 2,000 tokens written, the 1-hour class is cheaper for every distribution except the
shortest gaps (exponential, mean 2 minutes). With 100,000 written, the 5-minute class is
cheaper for every distribution except the longest (mean 60 minutes).

### E5. Sensitivity

`npx warm-prefix bench --only E5`. 12 implementation sessions, three models; one knob varies
at a time. Values are cost relative to all-frontier under the same knob values.

| price step | knob              | range                | cache-blind    | break-even-survival | hindsight optimum |
| ---------- | ----------------- | -------------------- | -------------- | ------------------- | ----------------- |
| 5x         | write premium     | 1.00 to 2.00 x input | 0.359 to 0.424 | 0.364 to 0.427      | 0.347 to 0.397    |
| 5x         | read price        | 1.00 to 0.05 x input | 0.248 to 0.419 | 0.251 to 0.422      | 0.248 to 0.394    |
| 5x         | output multiplier | 1.00 to 3.00 x       | 0.380 to 0.422 | 0.384 to 0.428      | 0.363 to 0.405    |
| 2x         | write premium     | 1.00 to 2.00 x input | 0.648 to 0.754 | 0.643 to 0.764      | 0.604 to 0.655    |
| 2x         | read price        | 1.00 to 0.05 x input | 0.464 to 0.747 | 0.468 to 0.755      | 0.464 to 0.652    |
| 2x         | output multiplier | 1.00 to 3.00 x       | 0.681 to 0.815 | 0.675 to 0.815      | 0.623 to 0.740    |

The cheaper cached reads are, the less routing saves: with a 2x price step the best possible
schedule saves 54% at a read price equal to input and 35% at 0.05 x input. If the cheaper
models need three times the output tokens for the same turn, the optimum on the 2x ladder
still saves 26%.

### E6. Scheduler cost

`npx warm-prefix bench --only E6`. One synthetic mission session per length, compacted at
160,000 tokens, ladders of 2 to 5 models. Single runs on the machine above.

| turns  | models | search    | replay ms | optimum ms | peak states |
| ------ | ------ | --------- | --------- | ---------- | ----------- |
| 1,023  | 2      | exact     | 7.1       | 25         | 13          |
| 1,023  | 3      | exact     | 3.2       | 141        | 157         |
| 1,023  | 4      | exact     | 4.0       | 4,026      | 5,115       |
| 1,023  | 5      | exact     | 4.6       | 76,908     | 62,624      |
| 1,023  | 5      | width 256 | 4.2       | 1,657      | 253         |
| 10,242 | 2      | exact     | 24.9      | 212        | 14          |
| 10,242 | 3      | exact     | 44.3      | 1,523      | 198         |
| 10,242 | 5      | width 256 | 26.7      | 17,857     | 256         |

Replaying 10,242 turns takes 25 to 44 ms. The exact search is linear in the session length and
grows steeply with the number of models whose caches can be warm at once: five models take 77
seconds for 1,023 turns. `optimalSchedule` with `maxStates` keeps the cheapest states per turn
instead; at width 256 it returned the exact optimum on every length where both ran, which is
an observation on these sessions, not a guarantee.

### E7. What the remaining-turns estimate is worth

`npx warm-prefix bench --only E7`. The sessions of E2 and one rule, the break-even rule, with
seven sources for its horizon: fixed guesses of 2, 8 and 32 turns; the survival curve fitted
on other sessions; the Bayesian estimate, which starts each session from a prior of one run
of 8 turns and learns from the session itself; the same with the prior fitted on other
sessions first; and the true number of turns each stretch has left, which no harness can
know. Values are total cost over the hindsight optimum; cache-blind is there for reference.

| profile           | scenario       | cache-blind | fixed 2 | fixed 8 | fixed 32 | survival curve | Bayes | Bayes + corpus | true length |
| ----------------- | -------------- | ----------- | ------- | ------- | -------- | -------------- | ----- | -------------- | ----------- |
| generic-explicit  | interactive    | 1.070       | 1.089   | 1.114   | 1.070    | 1.124          | 1.111 | 1.127          | 1.092       |
| generic-explicit  | implementation | 1.045       | 1.140   | 1.217   | 1.045    | 1.058          | 1.083 | 1.058          | 1.072       |
| generic-explicit  | mission        | 1.036       | 1.192   | 1.143   | 1.036    | 1.060          | 1.068 | 1.059          | 1.060       |
| generic-narrow    | interactive    | 1.139       | 1.129   | 1.117   | 1.139    | 1.143          | 1.122 | 1.142          | 1.099       |
| generic-narrow    | implementation | 1.090       | 1.299   | 1.217   | 1.090    | 1.081          | 1.134 | 1.088          | 1.082       |
| generic-narrow    | mission        | 1.074       | 1.374   | 1.164   | 1.074    | 1.106          | 1.093 | 1.102          | 1.071       |
| generic-automatic | interactive    | 1.009       | 1.014   | 1.009   | 1.009    | 1.020          | 1.013 | 1.020          | 1.015       |
| generic-automatic | implementation | 1.008       | 1.009   | 1.008   | 1.008    | 1.018          | 1.015 | 1.018          | 1.014       |
| generic-automatic | mission        | 1.005       | 1.015   | 1.005   | 1.005    | 1.016          | 1.013 | 1.016          | 1.010       |

The estimate is not what holds the rule back. With the true length of every stretch it is
still at 1.060 to 1.092 x the optimum on the 5x ladder, where cache-blind is at 1.036 to
1.070. It is below cache-blind in 3 of 9 rows, the three of the 2x ladder, and the lowest
column in 2. A fixed horizon of 32 turns gives the same total as cache-blind in all nine rows.
The Bayesian estimate, which needs no corpus, is below the survival curve in 6 of 9 rows and
behind it by at most 5.4 points (`generic-narrow`, implementation). Estimation error does not
order the policies: measured in turns against the true length left, that same estimate has
the largest mean absolute error of the four estimators in 8 of 9 combinations of scenario and
tier (5.2 turns against 1.7 for the survival curve on the lowest tier of the interactive
sessions; `bench/results/E7.md` has the table).

### E8. Replay time on sessions that only append

`npx warm-prefix bench --only E8`. One hand-built session per length under `generic-explicit`:
a system block and a request, then one 10-token block appended per turn, 20 seconds apart and
never rewritten, so every breakpoint the session has placed is still alive at the end. No real
session grows like this without compaction; it is the worst case for the simulator, which E6
does not cover because its sessions compact. "every entry kept" runs the same simulator with
entry folding switched off, which is how replay worked before. Medians of 5 runs with folding
and of 3 without, on the machine above.

| placement | turns  | with folding ms | every entry kept ms | entries tracked | live entries reported |
| --------- | ------ | --------------- | ------------------- | --------------- | --------------------- |
| anchored  | 1,000  | 1.3             | 29.9                | 2               | 1,001                 |
| anchored  | 3,000  | 5.7             | 225.6               | 2               | 3,001                 |
| anchored  | 10,000 | 14.9            | 2,900.9             | 2               | 10,001                |
| anchored  | 30,000 | 75.5            | not run             | 2               | 30,001                |
| tail      | 1,000  | 1.3             | 32.5                | 2               | 1,001                 |
| tail      | 3,000  | 5.3             | 311.5               | 2               | 3,001                 |
| tail      | 10,000 | 17.3            | 3,411.5             | 2               | 10,001                |
| tail      | 30,000 | 74.8            | not run             | 2               | 30,001                |

Replaying 10,000 appended turns takes 15 to 17 ms where it took 2.9 to 3.4 seconds. An entry
that a deeper entry with the same expiry makes redundant is counted instead of tracked (D29
in [docs/DESIGN.md](docs/DESIGN.md)), and the ledger is the same either way: in the six cases
where both variants ran, the two ledgers were identical as JSON, cache summaries included.
With folding the time is close to linear in the length but not quite: 30 times the turns
took 56 to 57 times as long.

## Assumptions behind counterfactual pricing

`replay` prices what happened. Every other number (`reprice`, `optimal`, `regret`) prices
something that did not happen, under assumptions that are printed with each result:

- The transcript is held fixed. Another model is assumed to receive the same prompt segments
  and to produce the same number of output tokens on every turn. `tokenizerRatio` and
  `outputMultiplier` per model relax this by a constant factor; nothing models a different
  number of turns.
- Timing is held fixed. Requests start when they did in the recording, so cache expiry is
  evaluated against the recorded clock even though another model would answer faster or slower.
- A turn may run on any model at or above its `minTier`. The trace carries that tier; the tool
  does not judge it. With `tierPolicy: "penalty"` a lower tier is allowed at an expected retry
  surcharge instead.
- Breakpoints are placed at the stable system/tools boundary, at the end of the prompt and at
  the deepest live entry, so a warm prefix is always found (`placement: "anchored"`).
  `placement: "tail"` models a harness that only marks the end of the prompt.
- Prices and cache rules are those of the profile on its as-of date. Batch discounts, priority
  tiers, regional multipliers and rate limits are not modelled.
- The hindsight optimum knows the whole session in advance. It is a lower bound for the given
  transcript over assignments of models to turns, not a policy.
- Keep-alive requests recorded in a trace are priced by `replay` and sent as recorded by
  `reprice`. The optimum and the policies choose models only and run without them.

## Design decisions and trade-offs

The full list, D1 to D29, is in [docs/DESIGN.md](docs/DESIGN.md). The ones that shape the
results:

- Money is an integer number of picodollars in a `number`, checked against the exact range on
  every addition (about $9,007 per total). Nothing is rounded before printing. `bigint` would
  remove the ceiling at a large constant cost in the scheduler.
- One function prices a turn. Replay, the scheduler, the policies and the keep-alive simulator
  all call it, so they cannot disagree about a rule.
- The ledger is integer arithmetic; the closed forms are not. `shouldSwitch`, `breakEven` and
  `keepAlivePlan` work in floating point on estimates (mean growth and output per turn, a gap
  distribution). A break-even is settled by evaluating the cost difference at the integers
  next to its root, and one at or beyond 2^53 turns is reported as never. The `breakeven`
  tables name the cheaper side by the sign of that same difference (`pays`), so the column
  agrees with the break-even on every row. The two costs beside it are exact inside the money
  range above and rounded past it, where costs a few picodollars apart print as one number.
- A read restarts the lifetime of every entry inside the prefix read, not only of the entry
  that matched. This makes "a warmer cache never costs more" true, which the scheduler's
  pruning needs; it can overstate the life of a shallow entry the request did not mark.
- Lifetimes count from the start of a request, and an entry is dead at its expiry, not after.
  Both are the conservative reading.
- The scheduler is exact and therefore exponential in the number of models (E6). It reports
  when a width limit made the result a bound instead of the optimum.
- Profiles are data. A price sheet is a JSON file with an as-of date; no code names a model.
- Importing from usage logs never guesses a cache miss into a rewrite. What the log does not
  show is left for `reconcile` to report.

## Limitations

- The corpus is synthetic. The scenario packs were written to look like ordinary
  software-engineering agent sessions; they were not fitted to recorded sessions, and the
  experiment numbers describe them, not production traffic. The only provider-shaped data are
  small fixtures whose usage was derived by hand from the rules.
- Token counts are held fixed across models. Real models tokenize differently and write
  different amounts; the two scaling knobs are a crude stand-in.
- Provider cache rules drift. The profiles are dated snapshots; minimum cacheable sizes,
  lookback windows and lifetimes have changed before and will change again. `reconcile`
  against real usage is the check that a profile still matches.
- Answer quality is out of scope. `minTier` says which models may run a turn; whether a cheaper
  model would have needed more turns, or failed, is not modelled.
- Automatic caching is modelled without a write premium, and prices that depend on prompt
  length are not modelled. The recorded profile therefore leaves out one current model.
- The hindsight optimum does not search over keep-alive requests. A harness that pings can
  cost less than it, as the harness example does ($2.2179 against $2.8116).
- Sessions are priced independently and requests of one session are applied in order of start
  time. A forked subagent reading its parent's cache and requests that overlap in time are
  covered only by the fork-versus-spec break-even.
- Replay time grows with the number of cache entries that have to be tracked at once. Entries
  that a deeper entry makes redundant are folded into it, so a session that only appends
  replays in time close to linear in its length (E8). A profile that does not refresh on
  read, or a session with many branches alive at once, still tracks one entry per breakpoint
  until it expires.
- A trace imported from a usage log has no content hashes. Edits in the middle of a prompt that
  leave it longer are indistinguishable from appends.

## Adding a provider profile

A profile is one JSON file. Copy `profiles/generic-explicit.json` and change:

| field                                                             | meaning                                                                                                                                                             |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `description`                                               | the id is also the file name; a recorded sheet ends its id with its date                                                                                            |
| `asOf`                                                            | the date the prices and rules were read, `YYYY-MM-DD`; printed with every result                                                                                    |
| `synthetic`                                                       | `false` for a recorded sheet, which must then list `sources` (URLs)                                                                                                 |
| `cache.mode`                                                      | `explicit` (breakpoints, priced writes) or `automatic` (longest common prefix, no write premium)                                                                    |
| `cache.lifetimes`, `defaultLifetime`                              | lifetime classes with their length in milliseconds                                                                                                                  |
| `cache.refreshOnRead`, `ttlAnchor`                                | whether a read restarts the lifetime, and whether it counts from the `start` or the `end` of a request                                                              |
| `cache.minCacheableTokens`                                        | smallest cacheable prompt; a model may override it                                                                                                                  |
| `cache.maxBreakpoints`, `lookbackBlocks`, `readGranularityTokens` | explicit-mode breakpoint limits; automatic-mode read step                                                                                                           |
| `models[]`                                                        | `id`, `tier` (higher runs harder turns), and `input`, `cacheRead`, `cacheWrite` per lifetime class, `output` in micro-dollars per million tokens ($5.00 is 5000000) |

A profile is named by its id when it is in `profiles/`, or by a path to the file. The shipped
recorded sheet, with the model names of the example trace mapped onto it:

```bash
npx warm-prefix profiles
```

```bash
npx warm-prefix replay examples/traces/detour.jsonl --profile claude-api-2026-12-30 \
  --alias syn-large=claude-opus-5-6 --alias syn-medium=claude-sonnet-5-6
```

The loader rejects a sheet whose cached-read price is above its input price or above a write
price, since the scheduler relies on a warmer cache never costing more. A profile is only as
good as its agreement with billed usage: record a short session with the usage objects the
provider returned and run `warm-prefix reconcile` on it with the new profile before trusting
any counterfactual. To ship the profile with the package, put it in `profiles/`;
`test/profiles.test.ts` then checks it with the others.

`profiles/claude-api-2026-12-30.json` is a recorded sheet: list prices and caching rules as
published on that date, with the two pages they were read from. It is a dated snapshot and is
never presented as current.

## Roadmap

Not done yet:

- Prices that depend on prompt length (long-context rates), and with them the model the
  recorded profile leaves out.
- Automatic caching with priced writes, and a second recorded profile that needs it.
- Keep-alive requests as part of the hindsight search.
- Pricing a forked subagent against its parent's cache across sessions.
- Publishing the package to the npm registry.
- Running the 300-seed sweep of the property tests described in
  [CONTRIBUTING.md](CONTRIBUTING.md) to the end, and pinning whatever it finds.
- A systematic pass over very large inputs and over every option of `synth`, `report` and
  `bench` with values that make no sense, as `test/cli-options.test.ts` does for the other
  commands.

## Documentation

- [docs/PAPER.md](docs/PAPER.md): a short technical report: the problem, the method, the
  evaluation on the committed results, the limitations and related work.
- [docs/TRACE.md](docs/TRACE.md): the trace format and the usage-log import rules.
- [docs/DESIGN.md](docs/DESIGN.md): the cache rules stated exactly, the scheduler's state
  abstraction, dominance and complexity, and the design decisions.
- [docs/THEORY.md](docs/THEORY.md): derivations of the break-even forms and the keep-alive
  bounds with worked examples, the remaining-turns estimate, and the argument that folding
  cache entries in replay is exact.
- [bench/results/](bench/results/): the full experiment tables.
- [CONTRIBUTING.md](CONTRIBUTING.md), [CHANGELOG.md](CHANGELOG.md).

## License

MIT. See [LICENSE](LICENSE).
