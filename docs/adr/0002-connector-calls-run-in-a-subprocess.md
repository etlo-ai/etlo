# ADR 0002: Connector calls run in a subprocess

Liveness isolation, **not** a security sandbox: hung regexes, runaway loops, native crashes, or memory spikes must not stall the engine or other syncs.

- **Not in-process guards:** leaves infinite loops, native crashes, and memory spikes unguarded.
- **Not Bun `Worker`:** Bun ignored worker memory caps (a 64 MB cap grew to 4.7 GB) and a native crash still kills the engine.
- **Not sync-runner-level isolation:** check, discover, and test calls would still need a second mechanism.
