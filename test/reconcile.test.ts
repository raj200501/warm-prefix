/**
 * Reconciliation fixtures. The expected usage in each fixture file was derived by hand from the
 * cache rules in docs/DESIGN.md, not produced by running the simulator. The derivations are
 * written out below so that a reader can check both the rules and the arithmetic.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadProfile, parseTrace, reconcile } from '../src/index.js';

const fixture = (name: string) =>
  parseTrace(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'))[0]!;

describe('reconcile fixtures', () => {
  /*
   * fx-explicit, profile generic-explicit: explicit breakpoints, 5-minute lifetime restarted on
   * read, minimum cacheable prefix 1,024 tokens. Breakpoints sit at the end of the system/tools
   * run (3,000 tokens) and at the prompt tail, so with a tail breakpoint nothing is ever billed
   * as plain input: every prompt token is either read from the cache or written to it.
   *
   *   t   time   model   prompt                                   derivation
   *   0     0s   large   1800+1200+400            = 3,400         cold: write 3,400.
   *                                                               Entries (large): 3,000 and 3,400, both expire at 300s.
   *   1    30s   large   3,400+250+900            = 4,550         3,400 entry alive (30 < 300): read 3,400, write 1,150.
   *                                                               Entries (large): 3,000, 3,400, 4,550, all expire at 330s.
   *   2    90s   medium  4,550+300+600            = 5,450         first request on medium: write 5,450.
   *                                                               Entries (medium): 3,000 and 5,450, expire at 390s.
   *   3   150s   large   5,450+200+500            = 6,150         back on large; its 4,550 entry is alive (150 < 330):
   *                                                               read 4,550, write 1,600. Entries (large) expire at 450s.
   *   4   460s   large   6,150+150+1000           = 7,300         460 >= 450: every large entry is dead: write 7,300.
   *                                                               Entries (large): 3,000 and 7,300, expire at 760s.
   *   5   470s   large   keep sys+tools, +500+300 = 3,800         compaction. The history is new, but the 3,000-token
   *                                                               stable entry is alive: read 3,000, write 800.
   *   6   480s   medium  3,800+120+700            = 4,620         medium entries expired at 390s: write 4,620.
   *   7   500s   medium  4,620+80+400             = 5,100         4,620 entry alive: read 4,620, write 480.
   *
   * Cost check in micro-dollars (tokens x $/MTok). large: write 6.25, read 0.50, output 25.
   * medium: write 1.25, read 0.10, output 5.
   *   t0 3400*6.25 + 250*25                 = 21,250 + 6,250          = 27,500
   *   t1 1150*6.25 + 3400*0.5 + 300*25      = 7,187.5 + 1,700 + 7,500 = 16,387.5
   *   t2 5450*1.25 + 200*5                  = 6,812.5 + 1,000         =  7,812.5
   *   t3 1600*6.25 + 4550*0.5 + 150*25      = 10,000 + 2,275 + 3,750  = 16,025
   *   t4 7300*6.25 + 100*25                 = 45,625 + 2,500          = 48,125
   *   t5 800*6.25 + 3000*0.5 + 120*25       = 5,000 + 1,500 + 3,000   =  9,500
   *   t6 4620*1.25 + 80*5                   = 5,775 + 400             =  6,175
   *   t7 480*1.25 + 4620*0.1 + 60*5         = 600 + 462 + 300         =  1,362
   *                                                             total = 132,887 micro-dollars
   */
  it('agrees with hand-derived usage under explicit breakpoints', () => {
    const result = reconcile(fixture('reconcile-explicit.jsonl'), loadProfile('generic-explicit'));
    expect(result.compared).toBe(8);
    expect(result.matched).toBe(8);
    expect(result.rows.every((r) => r.match)).toBe(true);
    // 132,887 micro-dollars, in picodollars.
    expect(result.ledger.totals.total).toBe(132_887_000_000);
  });

  it('agrees under tail-only placement too, because every entry is within the lookback window', () => {
    // The deepest return (turn 3) looks back 9 - 5 = 4 blocks, well inside the 20-block window.
    const result = reconcile(fixture('reconcile-explicit.jsonl'), loadProfile('generic-explicit'), {
      placement: 'tail',
    });
    expect(result.matched).toBe(8);
  });

  it('reports the turn where the provider missed a cache the rules say was warm', () => {
    // Same session, but the recorded usage of turn 3 shows a full write (6,150) and no read.
    const result = reconcile(
      fixture('reconcile-explicit-miss.jsonl'),
      loadProfile('generic-explicit'),
    );
    expect(result.matched).toBe(7);
    const bad = result.rows.filter((r) => !r.match);
    expect(bad.map((r) => r.index)).toEqual([3]);
    expect(bad[0]!.delta).toEqual({
      inputTokens: 0,
      cacheWriteTokens: 4_550,
      cacheReadTokens: -4_550,
      outputTokens: 0,
    });
  });

  /*
   * fx-automatic, profile generic-automatic: every request caches its whole prompt, a later
   * request reads the longest common prefix rounded down to 1,024 + k*128 tokens, there is no
   * write charge, and the single 10-minute lifetime restarts on use.
   *
   *   t   time   prompt                            derivation
   *   0     0s   3,400                             nothing cached: input 3,400.
   *   1    30s   3,400+250+900 = 4,550             shares 3,400 tokens with turn 0. (3,400-1,024)/128 = 18.56,
   *                                                so 1,024 + 18*128 = 3,328 are read; input 4,550-3,328 = 1,222.
   *   2   700s   4,550+300+600 = 5,450             670s after the last use, past the 600s lifetime: input 5,450.
   *   3   710s   keep 3,000, +500+300 = 3,800      compaction; shares the 3,000-token system/tools prefix with
   *                                                turn 2. (3,000-1,024)/128 = 15.44, so 1,024 + 15*128 = 2,944
   *                                                are read; input 856.
   *   4   720s   3,800+100+500 = 4,400             shares 3,800 with turn 3. (3,800-1,024)/128 = 21.69, so
   *                                                1,024 + 21*128 = 3,712 are read; input 688.
   */
  it('agrees with hand-derived usage under automatic caching', () => {
    const result = reconcile(
      fixture('reconcile-automatic.jsonl'),
      loadProfile('generic-automatic'),
    );
    expect(result.compared).toBe(5);
    expect(result.matched).toBe(5);
    // large: input 2.00, cached read 0.50, output 8.00 $/MTok.
    // input (3400+1222+5450+856+688)*2 = 23,232; read (3328+2944+3712)*0.5 = 4,992; output 940*8 = 7,520.
    expect(result.ledger.totals.total).toBe((23_232 + 4_992 + 7_520) * 1_000_000);
  });

  it('counts turns without recorded usage as missing rather than mismatched', () => {
    const session = fixture('reconcile-explicit.jsonl');
    delete session.turns[2]!.usage;
    const result = reconcile(session, loadProfile('generic-explicit'));
    expect(result.compared).toBe(7);
    expect(result.matched).toBe(7);
    expect(result.missing).toBe(1);
  });
});
