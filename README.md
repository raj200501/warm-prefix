# warm-prefix

Cache-exact cost accounting for model routing in long agent sessions: prices every switch
against the prompt cache it invalidates, with a hindsight-optimal baseline.

Status: the trace format, provider profiles, cache state machine and exact ledger are in place
(`warm-prefix replay`, `warm-prefix reconcile`). Counterfactual pricing, the hindsight optimum,
online policies, break-even and keep-alive analysis are being added next; this README grows
with them.

## Try it

```bash
npm install
npm run build
node dist/cli.js replay examples/traces/detour.jsonl
```

This prices a small hand-written example session turn by turn under the synthetic
`generic-explicit` profile. Prices come from a profile with an as-of date; none is a live price.

## Documentation

- [docs/TRACE.md](docs/TRACE.md): the trace format.
- [docs/DESIGN.md](docs/DESIGN.md): the cache rules, stated exactly, and the design decisions.

## License

MIT
