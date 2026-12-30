# warm-prefix

Cache-exact cost accounting for model routing in long agent sessions: prices every switch
against the prompt cache it invalidates, with a hindsight-optimal baseline.

Status: the library and the CLI are in place (replay, reconcile, hindsight optimum, online
policies and their regret, break-even and keep-alive analysis, a seeded synthetic generator,
an HTML report and the experiments). Usage-log adapters, more hardening tests and the full
README with the experiment tables are being added next.

## Try it

```bash
npm install
npm run demo
```

The demo prices one synthetic session offline under the synthetic `generic-explicit` profile:
as recorded, under the hindsight-optimal schedule and under five online routing policies. It
needs no network and no API key. Prices come from a profile with an as-of date; none is a live
price.

```bash
node dist/cli.js --help
node dist/cli.js replay examples/traces/detour.jsonl
node dist/cli.js optimal examples/traces/detour.jsonl
node dist/cli.js keepalive --model syn-large --warm 100000 --gap 20m
```

## Experiments

`bench/results/` holds the output of `node dist/cli.js bench`: six experiments on synthetic
sessions, each with its setup, the command that regenerates it, and the date and machine it
ran on. They are simulations under stated assumptions, not measurements against a provider.

## Documentation

- [docs/TRACE.md](docs/TRACE.md): the trace format.
- [docs/DESIGN.md](docs/DESIGN.md): the cache rules, stated exactly, the scheduler and the
  design decisions.
- [docs/THEORY.md](docs/THEORY.md): derivations of the break-even forms and keep-alive bounds.

## License

MIT
