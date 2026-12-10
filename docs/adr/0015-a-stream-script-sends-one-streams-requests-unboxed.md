# ADR 0015: Stream scripts run unboxed in project connectors only

Plain JS stream scripts run unboxed inside the connector subprocess (ADR 0002) for multi-request APIs declarative specs cannot express. The static check is an interface guardrail so a sandbox can be dropped in later, **not** a security boundary.

- **Not QuickJS-WASM (`quickjs-emscripten`):** tested in Bun — memory caps failed without manual WASM sizing, slow host calls overran deadlines by tens of seconds, `worker.terminate()` did not reliably stop guests, and the package is thinly maintained.
- **Not whole-code connectors or community scripts:** loses static spec inspection; keeping scripts project-only and HTTP-only keeps community connectors and signed-in browser sessions data-only.
- **Accepted risks / future gate:** Syncing an untrusted project folder runs its scripts with local access; served-engine admins can run host code. A cloud engine **must** refuse stream scripts until real isolation exists.
