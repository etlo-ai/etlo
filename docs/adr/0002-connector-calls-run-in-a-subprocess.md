# Connector calls run in a subprocess of their own

Every call into a connector runs in a dedicated `--smol` Bun subprocess (rather than in the engine's process), while the
engine keeps storage, checkpoints and the secret store. A single run stays on one subprocess so discover and stream reads
share run-local state such as exchanged tokens and parent stream records; idle workers may be pooled across runs and
are recycled on error, timeout, or memory cap. We chose a subprocess for liveness isolation: a hung regex,
runaway loop, native crash or memory spike in a connector must never freeze other syncs, the app's connection or the
stall watchdog, and the engine can stop or kill a subprocess on a timeout or memory cap. The boundary is for keeping
the engine alive, not a security sandbox.

## Considered options

- **Guarding everything in the engine's thread**: requires owning a custom backtracking-safe regex engine, clock checks
  and JSONata internals, and still leaves loops and memory unguarded.
- **A Bun `Worker` per call**: starts faster and `terminate()` stops a stuck loop, but Bun ignored worker memory
  limits (a 64 MB cap grew to 4.7 GB) and a native crash still takes the engine down.
- **Isolating at the sync runner seam** (the whole sync in another process): check, discover and test runs would still
  need a second mechanism, and stream state and normalization would leave the engine.
