# Working in Etlo

Local-first dashboards: connectors pull data into DuckDB on the user's machine, SQL models transform it, and dashboards read cached results.

## Workflow
- Work in your own worktree and run `bun install` first; keep the main checkout on `main` for merges only.
- Use `bun run check:static` for fast feedback (4s), run `bun run fix` before committing, and give commits and `bun run check` a 600000 ms timeout.
- Turn repeated review conventions into lint rules in `tooling/oxlint-plugin/` instead of doc lines.
- Before writing TypeScript or UI code, read `CODING_STANDARDS.md`.
- When debugging an installed app, start from `docs/debugging.md`.

## Domain boundaries
- Secret values never reach logs or error messages; pass anything that may contain one through `redact`.
- When changing auth, routes, connectors, or agent tools, read `docs/security.md`.
- Check `GLOSSARY.md` for canonical domain terms and `docs/adr/` for recorded architectural decisions.
- When filing or updating issues and specs (`etlo-ai/etlo`), follow `docs/agents/issue-tracker.md`.

## Tests
- Test at the lowest layer that would fail, in the colocated test file before adding a new one. Keep one end-to-end boundary probe per security/durability invariant and push input permutations to unit tests.
- Skip tests for trivial `createStore` wrappers, type-guaranteed defaults, UI copy/toast wording, Tailwind/static-markup checks (`renderToStaticMarkup`), callback-wiring mirrors, and Markdown prompt prose.
- Bug fixes reproduce red before the fix and pass after; UI changes are verified in the running app (`/launch-app`) with `bun run proof` (`patterns`, `walk`, or colocated `*.proof.ts` suites run via `proof:run --built` on merges to `main`). Include a repeatable `Proof:` line in commit messages.
- New HTTP routes or agent tools get refusal cases under `packages/engine/src/security/`.
- Any new static analyzer, cache-skip optimization, or query planner ships with a paired differential `fast-check` test against real runtime execution.
- Changes to `auth/`, `http/`, `mcp/`, `sync/`, or `connector-sdk/` security boundaries must pass `bun run mutate --changed`.
