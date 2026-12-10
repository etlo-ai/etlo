# Working in Etlo

Local-first dashboards: connectors pull data into DuckDB on the user's machine, SQL models transform it, and dashboards read cached results.

## Workflow
- In a fresh worktree, run `bun install` first.
- Run `bun run check:static` for fast feedback (types, oxlint, oxfmt, knip) and `bun run fix` before finishing; give `bun run check` and commits a 600s timeout.
- Turn repeated review conventions into lint rules in `tooling/oxlint-plugin/` instead of prose.

## Domain judgment calls
- Security & boundaries: read [docs/security.md](docs/security.md) when touching auth, HTTP routes, connectors, secrets, or agent tools. Every new HTTP route or agent tool gets refusal probes under `packages/engine/src/security/`.
- Front-end state: read [docs/frontend-state.md](docs/frontend-state.md) before writing UI stores or mutations.
- Desktop UI: compose `~/components/ui/*` and follow [apps/desktop/DESIGN.md](apps/desktop/DESIGN.md); verify visual changes with `bun run proof`.
- Tests: test at the lowest layer that would fail in the colocated test file; skip trivial wrapper/copy/static-markup tests.
