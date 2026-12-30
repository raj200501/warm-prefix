# Experiment results

Simulations on synthetic sessions under the stated profiles. Nothing here was measured
against a provider. Each file states its setup and the command that regenerates it.

Generated on 2026-12-30 with Node v22.24.0 on linux x64, 4 x Intel(R) Xeon(R) Processor @ 2.10GHz, 16 GB RAM; seed 1, full run.

| experiment | what it shows | seconds |
| --- | --- | --- |
| [E1](E1.md) | Cache-blind and cache-aware routing relative to all-frontier | 6.1 |
| [E2](E2.md) | Regret of each online policy per scenario | 6.2 |
| [E3](E3.md) | Keep-alive: savings and measured competitive ratios | 0.2 |
| [E4](E4.md) | Lifetime class chosen at write time | 0.2 |
| [E5](E5.md) | Sensitivity to write premium, read price and output multiplier | 9.1 |
| [E6](E6.md) | Scheduler runtime and memory against trace length and model count | 149.8 |
| [E7](E7.md) | What the remaining-turns estimate is worth to the break-even rule | 6.4 |
| [E8](E8.md) | Replay time on sessions that only append | 21.7 |
