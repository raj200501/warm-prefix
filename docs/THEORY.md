# Theory

Derivations of the closed forms in `src/breakeven.ts` and of the bounds in `src/keepalive.ts`,
and the argument for the entry folding in `src/ledger.ts`. Every formula here is checked by a
test against the simulator (`test/breakeven.test.ts`, `test/keepalive.test.ts`,
`test/folding.test.ts`), the worked examples included; the tests are the authority if the two
ever disagree.

Notation. Prices are per token: `read` for a token read from the cache, `write` for a prompt
token that is not (the cache-write price of the lifetime class with explicit breakpoints, the
plain input price with automatic caching), `out` for an output token.

## 1. Cost of a run

A _run_ is `N` consecutive turns on one model. The first prompt has `P` tokens of which `W`
are cached on that model; every later turn appends `g` tokens; every turn produces `o` output
tokens. Gaps between turns are shorter than the cache lifetime.

- Turn 0 reads `W` and writes `P - W`: `read*W + write*(P - W) + out*o`.
- Turn `i >= 1` reads the previous prompt and writes the `g` new tokens:
  `read*(P + (i-1)*g) + write*g + out*o`.

Summing, with `first = read*W + write*(P - W)`, `later = read*P + write*g`,
`drift = read*g` and `output = out*o`:

```text
C(N) = first + N*output + (N-1)*later + drift*(N-1)*(N-2)/2
     = (drift/2)*N^2 + (output + later - 3*drift/2)*N + (first - later + drift)
```

`runPolynomial` returns these three coefficients. The quadratic term is the cost of re-reading
a prompt that keeps growing. All three decisions below compare two such polynomials, so each
reduces to: find the smallest integer `N >= 1` with `a*N^2 + b*N + c > 0`.

`firstPositive` solves that from the roots of the quadratic and then settles the answer by
evaluating the polynomial at the integers next to the root, so floating-point error in the
square root cannot move the result. Each root is computed in the form that does not subtract
two nearly equal numbers, so the starting point is next to the answer whatever the size of the
coefficients, and a root at or beyond 2^53, where `N + 1` is no longer a different number from
`N`, is reported as never. `firstPositiveNumeric` is the fallback: it tries
`N = 1, 2, ...` in turn. The tests require both to agree with each other and with a turn-by-turn
simulation of both alternatives.

## 2. Switching models

Stay on the current model (rates `s`, `W_s` tokens warm) or move to a candidate (rates `c`,
`W_c` tokens warm, usually 0). With a tokenizer ratio `rho` and an output multiplier `mu` for
the candidate, its run has `P*rho`, `g*rho` and `o*mu` in place of `P`, `g` and `o`.

```text
D(N) = C_stay(N) - C_candidate(N)
```

The break-even is the smallest `N >= 1` with `D(N) > 0`: the number of remaining turns from
which the switch has paid for the candidate's cold start. If the candidate is dearer per turn
in the long run the answer is "never"; if it is cheaper even on the first turn, it is 1.

`shouldSwitch` evaluates the same two runs for an estimated number of remaining turns `n` and
adds the cost of coming back. Had the session stayed, the whole previous prompt,
`P + (n-1)*g` tokens, would be cached on the current model when the stretch ends. After a
detour it finds only what survived: `sigma * W_s`, where `sigma` is the probability that the
current model's entries outlive the detour. The tokens in between are written instead of read:

```text
returnCost = p_return * (write_s - read_s) * (P + (n-1)*g - sigma*W_s)
switch  <=>  C_stay(n) - C_candidate(n) - returnCost  >  h * rewarmCost
rewarmCost = (write_c - read_c) * max(0, W_s*rho - W_c)
```

`h` is the hysteresis: a switch must save at least `h` times what the candidate's cold start
costs beyond a warm one, which keeps a policy from flapping when the estimate of `n` is noisy.

Worked example (`generic-explicit`, per MTok: `syn-large` read $0.50, 5-minute write $6.25,
output $25; `syn-medium` read $0.10, write $1.25, output $5): `P = 60,000`, of which
`W_s = 58,500` are warm on `syn-large` and nothing on `syn-medium`, `g = 1,500`, `o = 400`.
In micro-dollars:

```text
              first    later   drift   output
stay         38,625   39,375     750   10,000
candidate    75,000    7,875     150    2,000

C_stay(1) =  48,625   C_candidate(1) = 77,000   D(1) = -28,375
C_stay(2) =  98,000   C_candidate(2) = 86,875   D(2) =  11,125   =>   break-even N = 2
C_stay(3) = 148,125   C_candidate(3) = 96,900   D(3) =  51,225
```

`warm-prefix breakeven switch --from syn-large --to syn-medium --prompt 60000 --growth 1500 --output 400`
prints the same costs. The way back moves the decision. With `p_return = 1` and `h = 0.25`
the threshold is `0.25 * (1.25 - 0.10) * 58,500 = 16,819`, and

```text
n = 2, sigma = 1:  returnCost = 5.75 * (61,500 - 58,500) =  17,250
                   11,125 -  17,250 < 16,819   stay
n = 3, sigma = 1:  returnCost = 5.75 * (63,000 - 58,500) =  25,875
                   51,225 -  25,875 > 16,819   switch
n = 3, sigma = 0:  returnCost = 5.75 *  63,000           = 362,250
                   51,225 - 362,250 < 16,819   stay
```

A detour to `syn-medium` pays from 3 turns on if the cache on `syn-large` survives it, and
only from 13 turns on if it does not.

## 3. Compaction

The prompt has `P` tokens, all cached; its leading `S` tokens (system and tools) survive a
compaction; the history `H = P - S` is replaced by a summary of `s` tokens. The summary is
written by one extra request that reads the prompt, appends an instruction of `q` tokens and
outputs `s` tokens.

Without compaction, turn `i` (counting from 0) costs `read*(P + i*g) + write*g + out*o`.
With compaction, turn 0 costs `read*S + write*(s + g) + out*o` and turn `i >= 1` costs
`read*(S + s + i*g) + write*g + out*o`. Growth and output cancel in the difference:

```text
turn 0:     saves read*H - write*s
turn i>=1:  saves read*(H - s)
call:       costs read*P + write*q + out*s
```

So compaction has paid for itself after `N` turns when

```text
(N - 1) * savingPerTurn > oneTimeCost
savingPerTurn = read * (H - s)
oneTimeCost   = call + write*s - read*H
```

If a different model writes the summary, it has nothing cached and the call costs
`write'*(P + q) + out'*s` at that model's rates.

Worked example (`generic-explicit`, `syn-large`: read $0.50, 5-minute write $6.25, output $25
per MTok): `P = 120,000`, `S = 3,000`, `s = 4,000`, `q = 300`.

```text
call          = 0.50*120,000 + 6.25*300 + 25*4,000   = 161,875 micro-dollars
oneTimeCost   = 161,875 + 6.25*4,000 - 0.50*117,000  = 128,375 micro-dollars
savingPerTurn = 0.50 * (117,000 - 4,000)             =  56,500 micro-dollars
(N - 1) * 56,500 > 128,375   =>   N = 4
```

`warm-prefix breakeven compaction --model syn-large --prompt 120000 --stable 3000 --summary 4000`
prints the same numbers.

## 4. Fork or brief

A subagent can start as a _fork_ (the parent's prompt plus a task of `t` tokens, on the
parent's model, where that prompt is cached) or from a _brief_ (the parent writes `b` output
tokens; the child starts with its own system prompt of `S_c` tokens plus the brief, on any
model).

```text
fork(N)  = C(N) on the parent's rates with P = P_parent + t,  W = P_parent
brief(N) = out_parent*b + C(N) on the child's rates with P = S_c + b,  W = S_c or 0
```

The break-even is the smallest `N` with `fork(N) - brief(N) > 0`. A fork is cheap to start and
expensive to continue, because every turn re-reads the parent's whole prompt; a brief costs the
parent's output up front and is cheap afterwards.

## 5. Keep-alive

After a request, a prefix of `W` tokens stays cached for one lifetime `ttl`. A _ping_ re-reads
it shortly before it would expire and restarts the lifetime. Pings follow a timetable: every
`I = ttl - margin` after the last request (the margin, 5 s by default, keeps a ping from racing
the expiry).

```text
r = read*W + out*pingOutputTokens  cost of one ping
B = (write - read)*W               cost of a miss: the prefix is written instead of read
```

A gap of length `G` needs `n(G) = 0` pings if `G < ttl`, else `floor((G - ttl)/I) + 1`.

### 5.1 Known gap

Either bridge the whole gap or do not ping at all; a partial bridge pays for pings and still
misses. The optimum is `min(n(G)*r, B)`.

### 5.2 Unknown gap: rent or buy

Not knowing `G`, each ping is rent and the miss is the purchase: the ski-rental problem. A
deterministic rule is "ping at most `j` times". If the gap needs `n <= j` pings the rule pays
`n*r`; otherwise it pays `j*r + B`. Against the optimum `min(n*r, B)` the worst case is a gap
that needs exactly `j + 1` pings:

```text
w(j) = (j*r + B) / min((j+1)*r, B)
```

`w` falls while `(j+1)*r <= B` and rises afterwards, so the best `j` is `K = ceil(B/r) - 1` or
`K - 1`; `rentOrBuyLimit` evaluates both. `w(K) = 1 + K*r/B < 2`, and it equals `2 - r/B` when
`r` divides `B`: the classical bound for deterministic ski rental, which no deterministic rule
can beat.

One correction is needed because of the timetable. A request that arrives inside the safety
margin, after a ping went out that the hindsight plan would not have sent, has paid for that
ping. Hence the guarantee is

```text
cost(G) <= w(j) * OPT(G) + r      for every G,
```

with the additive `r` only for gaps that end inside a margin. A property test checks this
inequality on random prices and adversarial gaps, and that `w(j)` is attained.

Worked example (`generic-explicit`, `syn-large`, `W = 100,000`, 5-minute lifetime, one output
token per ping), in micro-dollars:

```text
r = 0.50*100,000 + 25*1 = 50,025    B = (6.25 - 0.50)*100,000 = 575,000    B/r = 11.49
K = ceil(11.49) - 1 = 11
w(11) = (11*50,025 + 575,000) / 575,000     = 1.957
w(10) = (10*50,025 + 575,000) / (11*50,025) = 1.954     =>   ping at most 10 times
```

`warm-prefix keepalive --model syn-large --warm 100000` prints this plan.

### 5.3 Randomized rule

Draw the limit `j` from a distribution `q_0..q_K` so that the expected cost is the same
multiple `c` of the optimum for every gap. Let `E(n)` be the expected cost when the gap needs
`n` pings. Raising `n` by one costs a miss for the rules that stop at `n` and one more ping for
the rules that go on:

```text
E(n+1) - E(n) = q_n*B + r * sum_{j>n} q_j
```

Requiring `E(n) = c*n*r` for `n <= K` and `E(K+1) = c*B` gives, with `b = B/r`,

```text
q_K = c * (b - K) / b
q_n = (c - sum_{j>n} q_j) / b        for n = K-1, ..., 0
```

Writing `s_n = sum_{j>=n} q_j / c`, the recurrence is `1 - s_n = (1 - s_{n+1}) * (1 - 1/b)`,
so `1 - s_0 = (K/b) * (1 - 1/b)^K`, and since the probabilities sum to one:

```text
c = 1 / (1 - (K/b) * (1 - 1/b)^K)
```

Because `(1 - 1/b)^K <= exp(-K/b)` and `x*exp(-x) <= 1/e` on `[0, 1]`, `c <= e/(e-1) = 1.582`,
with equality in the limit of many cheap pings. `b = 2` gives `4/3` and `b = 3` gives `27/19`.
The same additive `r` applies as in 5.2. For the example of 5.2 (`K = 11`, `b = 11.49`) the
limit is drawn from 0 to 11 and `c = 1.542`.

### 5.4 Known gap distribution

If the gap distribution is known, the expected cost of "ping at most `j` times" is

```text
cost(j) = r * sum_{i=1..j} P(G > i*I)  +  B * P(G >= ttl + j*I)
```

While waiting, the only thing learnt is that the gap has not ended, and a skipped ping cannot
be made up for (the entry is gone). Every policy is therefore of the form "ping at most `j`
times", and `bayesLimit` takes the `j` with the lowest `cost(j)`. For a memoryless gap the
answer is all or nothing; for heavy tails it is a finite limit.

### 5.5 Lifetime class at write time

When a provider offers several lifetime classes at different write prices, the choice is made
when the entry is written. For each class the expected total is

```text
write_class * writtenTokens  +  cost(j*) under that class's ttl, r and B
```

where `j*` is the best limit of 5.4 for that class, and `B` uses the class's own write price
(a miss re-writes at the same class). `chooseLifetime` returns the class with the lowest total
and the alternatives. A long class wins when little is written now compared with what is at
stake during the gap, and loses when the request writes the whole prefix anyway.

## 6. How many turns are left

Section 2 needs `n`, the number of turns a candidate model will keep the session. For a model
of tier `k` that is the length of the current stretch of turns with a minimum tier of at most
`k`. Two estimators are implemented. Both estimate the number of turns left counting the one
about to be sent, for a stretch that has lasted `age` turns including it.

**Survival curve.** With the stretch lengths `L_1..L_m` of a corpus, the mean residual length
is

```text
E[L - age + 1 | L >= age] = mean of (L_i - age + 1) over the L_i >= age
```

and 1 when no stretch of the corpus reached that age.

**Bayesian estimate.** Assume that after each turn the stretch ends with probability `p`,
the same after every turn, so that lengths are geometric: `P(L = l) = p * (1 - p)^(l - 1)`
and, given `p`, the expected number of turns left is `1/p` at any age. `p` is unknown. With
the prior `p ~ Beta(a, b)` and the evidence of `e` stretches that have ended and `s` turns
that were followed by another turn of the same stretch (the `age - 1` turns of the current
one included), the posterior is `Beta(a + e, b + s)`, and

```text
E[1/p] = B(a + e - 1, b + s) / B(a + e, b + s) = (a + e + b + s - 1) / (a + e - 1)
```

for `a + e > 1`. Writing the prior as a mean length `m` worth `w` stretches, `a = w + 1` and
`b = w * (m - 1)`, and using that the ended stretches account for `sum L_i = e + s_ended`
turns:

```text
estimate = (w * m + sum L_i + age - 1) / (w + e)
```

a weighted mean of the prior and of what the session has shown, which grows by `1/(w + e)`
with every turn the current stretch survives. The default prior is `m = 8`, `w = 1`.
`updateRunPrior` is the same update applied to the stretches of a corpus. A unit test
compares the closed form with a numerical integral of the posterior.

The geometric model is a convenience. `bench/results/E7.md` measures how far both estimators
are from the true lengths and what that costs: little, because the horizon is not what limits
the rule of section 2.

## 7. Why folding cache entries is exact

`replay` does not track every cache entry (docs/DESIGN.md, D29). This section is the argument
that an entry it stops tracking can never matter again. It concerns explicit breakpoints;
with automatic caching a prompt replaces its prefixes by rule R7.

After the request of turn `t`, call an entry `u` _covered_ by an entry `c` of the same model
when

1. the prefix of `u` is a proper prefix of the prefix of `c` and holds fewer tokens;
2. the two have the same expiry and the same lifetime class;
3. every prompt from turn `t` on that contains `u` also contains `c`;
4. `u` does not end inside the leading run of system and tools blocks, so it is never a
   stable boundary, and under `tail` placement it holds more tokens than that run.

The simulator folds `u` into `c` when `c` is the entry at the tail of the prompt of turn `t`
and no other entry on that prompt holds as many tokens as `c`. The claim is that a covered
entry stays covered for as long as it would live, and that removing it changes no price, no
expiry and no keep-alive.

**Lookups.** A later request can find `u` only on a prompt that contains it, and that prompt
contains `c` (3). `c` is alive whenever `u` is (2). Under `anchored` placement `c` is then
found as well. Under `tail` placement `u` can only be found through the lookback window (4),
and `c`, being deeper, is inside the window whenever `u` is. Since `c` holds more tokens (1),
the hit is the same with and without `u`.

**Refreshes.** A read restarts the lifetime of every live entry inside the prefix it read
(R6). If `c` is refreshed, so is `u`, which lies inside it. If `u` is refreshed, the prompt
contains `c` (3) and the hit holds at least the tokens of `u`. Either the hit reaches `c`,
and `c` is refreshed too, or `c` is alive but was not found. That happens only under `tail`
placement with `c` outside the window; then no live entry is inside the window, since it
would be deeper than `c` and give a larger hit, so the hit is the stable boundary, which
holds fewer tokens than `u` (4), and `u` is not refreshed after all. Both entries therefore
move to `max(expiry, stamp + lifetime)` together and keep one expiry (2).

**New entries.** A request leaves an entry at its tail and one at its stable boundary unless
a live entry is already there. A covered entry is at neither place: at the tail, the prompt
would contain `u` without containing the longer `c` (1, 3), and the stable boundary is
excluded by 4. The same entries are created with and without `u`.

**Keep-alives.** A keep-alive re-reads the live entry with the most tokens on the last
prompt, the oldest one if several tie, and refreshes what lies inside it. `u` is never that
entry, because `c` is alive on the same prompt with more tokens. `u` and `c` are refreshed
together unless the target lies between them and ties with `c`. No such entry exists when
`u` is folded, because folding is skipped in a turn with a tie. None appears later either:
entries are created only at a tail or at a stable boundary; a tail between `u` and `c` is a
prompt that contains `u` without `c`, against 3; and a stable boundary cannot lie beyond
`u`, which is outside the leading run (4).

**Counts.** A covered entry expires exactly when its cover does, so the number of live
entries is the number of tracked ones plus, for each of them, the number folded into it; the
count is dropped when the cover expires. Covers compose: if `c` is later folded into `d`,
conditions 1 to 4 hold between `u` and `d`.

The conditions are each necessary. `test/folding.test.ts` has one hand-built session per
condition in which dropping it changes a ledger, and a property test that compares the
simulator with and without folding on random sessions with random keep-alives.
