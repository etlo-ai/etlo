# A stream script sends one stream's requests, unboxed, in project connectors only

A project connector may attach a plain JavaScript stream script to an HTTP stream to orchestrate requests that
declarative mechanisms cannot express (export jobs, recursive fetches, per-record follow-up calls), while the
declarative spec still owns the stream's schema, auth, confirmed hosts, pacing, retries, mapping and checkpoints. The
script runs unboxed inside the connector subprocess (ADR 0002), behind a static check that keeps scripts on the narrow
injected request interface so a sandbox can be added later without rewriting connectors. That static check is an
interface guardrail, not a security boundary.

We chose unboxed JavaScript for project connectors only because pure JSONata hooks have no I/O (ADR 0003) and cannot
express multi-request APIs, while refusing scripts in community connectors keeps the community data-only and untrusted.
What remains is a workspace owner's own agent writing code that runs on the owner's machine.

## Considered options

- **Declarative mechanisms only, no code**: every unsupported API shape blocks users until an app release; mechanisms
  remain preferred when built, with stream scripts covering the long tail.
- **A whole connector as code**: loses static spec inspection (stream list, columns, connector test diagnostics and Fix
  with agent).
- **QuickJS compiled to WebAssembly**: tested in Bun (`quickjs-emscripten`), where memory caps did not hold without
  manual WASM memory sizing, slow host calls overran deadlines by tens of seconds, `worker.terminate()` did not
  reliably stop guests, and the package was thinly maintained — too much runtime risk to own for local-only scripts.
- **Hash-based user approval for every script edit**: guards sharing a project folder with another person (not a
  current feature) at the cost of a trust screen on every edit.
- **Allow scripts in community connectors with code review**: adds a second trust class to the community for a tiny
  number of connectors.

## Consequences

- Connectors with stream scripts stay project-only (community publish refuses them) and HTTP-only (browser connectors
  run inside signed-in sessions and stay data-only per ADR 0008).
- A cloud engine must refuse stream scripts until real isolation exists; local desktop and self-hosted engines run
  them.
- Accepted risks: syncing an untrusted project folder runs its scripts with local machine access; on a served engine,
  an admin who can save connectors can run code on the host. Adding project sharing, community scripts or cloud-hosted
  scripts reopens the unboxed-vs-sandboxed choice.
