# Hooks are JSONata expressions at named hook points

When a declarative spec cannot express a data transformation an API needs (such as turning an awkward response into
records), the connector stays declarative and uses a JSONata expression at a named hook point (ADR 0001), under the
same step, time and size caps and with no I/O. We chose pure expressions over sandboxed JavaScript so community
connectors stay data that our runtime interprets and checks without running contributor code or maintaining a JS
sandbox. When a project connector needs custom request orchestration that no pure expression can do, that is handled
separately by a project-only stream script (ADR 0015), not by adding I/O to hooks.

## Considered options

- **Either a spec or a whole code connector**: a small gap forces a rewrite that loses static spec checks, the agent's
  reference and replay.
- **Arbitrary component replacement**: no fixed inputs and outputs to validate statically.
- **JavaScript hooks in QuickJS-WASM or SES**: makes community connectors untrusted code to sandbox and review, adds
  runtime/memory-cap complexity we would own, and still cannot cover request-making gaps without I/O.
