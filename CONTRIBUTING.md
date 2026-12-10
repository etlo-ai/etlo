# Contributing to Etlo

Thanks for helping improve Etlo.

## Prerequisites

- [Bun](https://bun.sh) (see `package.json` / `bun.lock` for the pinned version)
- Node.js >= 22.18 (used by `oxlint` to load `tooling/oxlint-plugin/`)
- Docker (only needed when running `bun run test:postgres` or building the self-hosted container)
- macOS for desktop packaging (`bun run package`); the engine and web UI develop and test on macOS and Linux.

## Setup and commands

```sh
bun install
bun run dev            # desktop app + engine sidecar
```

| Command | What it does |
|---|---|
| `bun run engine` | Engine alone on `http://127.0.0.1:4317`, token `dev`, workspace `./.etlo`, warehouse unencrypted |
| `bun run web` | React UI in a browser against that engine |
| `bun run dev:isolated` | Engine and UI in a browser on free ports with the checkout's own `.etlo` (for a worktree beside a running app) |
| `bun run dev:isolated --electron` | Desktop window with all data (workspace, secrets, logs) in `.etlo-electron` |
| `bun run dev:isolated --mock-agent` | Browser start with a scripted agent for UI work without an API key; supports `--fake-sign-ins`, `--auth`, and `--private-network` (see [`.agents/skills/launch-app/SKILL.md`](.agents/skills/launch-app/SKILL.md)) |
| `bun run check:static` | Locked install check, typecheck, lint, format check, and knip (~4s) |
| `bun run check` | `check:static` plus the full unit/integration test suite |
| `bun run test:postgres` | Live Postgres suite against Postgres 14 and 19 in Docker containers (`etlo-live-postgres-*`); also run automatically by the commit hook when touching Postgres connector/dial files |
| `bun run test:electron` | Electron browser-host conformance suite (requires Electron's binary and a display) |
| `bun run fix` | Format and apply lint fixes |
| `bun run package` | Local ad-hoc signed `Etlo.app`, `.dmg`, and `.zip` in `apps/desktop/release/` |
| `bun run release` | Signed, notarized release; see [docs/releasing.md](docs/releasing.md) |

## Conventions

- Read [CODING_STANDARDS.md](CODING_STANDARDS.md) before writing TypeScript or UI code.
- Check [GLOSSARY.md](GLOSSARY.md) for canonical domain terms and [docs/adr/](docs/adr/) for recorded architectural decisions.
- When changing auth, HTTP routes, connectors, or agent tools, read [docs/security.md](docs/security.md) and add refusal tests under `packages/engine/src/security/`.
- Never log or leak secret values; pass untrusted strings that could contain credentials through `redact`.
- Include a short description of how you verified the change in your pull request.

## Reference docs

- [docs/debugging.md](docs/debugging.md) — debugging an installed desktop app
- [docs/releasing.md](docs/releasing.md) — signed releases, updates, and community buckets
- [docs/agents/agent-scenarios.md](docs/agents/agent-scenarios.md) — real-model agent scenario checks
- [GLOSSARY.md](GLOSSARY.md), [CODING_STANDARDS.md](CODING_STANDARDS.md), and [docs/adr/](docs/adr/)
