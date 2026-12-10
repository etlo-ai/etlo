# Etlo

Local-first dashboards: connectors pull data into DuckDB, SQL models transform it, dashboards read cached results.

- Run `bun install` in a fresh worktree.
- Run `bun run check:static` (types, oxlint, oxfmt, knip) and `bun run fix` before finishing; `bun run test` for tests.
- Never leak secrets into logs or responses (`redact`); add security refusal probes under `packages/engine/src/security/` for new HTTP routes or agent tools.
