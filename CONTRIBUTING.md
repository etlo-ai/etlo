# Contributing to Etlo

Thanks for helping improve Etlo.

## Prerequisites

- [Bun](https://bun.sh) (see `package.json` / `bun.lock`)
- Node.js >= 22.18 (used by `oxlint` for `tooling/oxlint-plugin/`)
- Docker (only for `bun run test:postgres` or self-hosted container builds)
- macOS for desktop packaging (`bun run package`); engine and web UI develop and test on macOS and Linux.

## Commands

```sh
bun install
bun run dev            # desktop app + engine sidecar
```

| Command | Purpose |
|---|---|
| `bun run check:static` | Locked install check, typecheck, oxlint, oxfmt check, and knip (~4s) |
| `bun run check` | `check:static` + full unit/integration test suite |
| `bun run fix` | Auto-format and apply lint fixes |
| `bun run dev:isolated` | Isolated engine + web UI on free ports (`--electron`, `--mock-agent`, `--auth`) |
| `bun run test:postgres` | Live Postgres suite in Docker |
| `bun run test:electron` | Electron browser-host conformance suite |
| `bun run package` | Local macOS `.app`, `.dmg`, and `.zip` build |

## Guidelines

- Repo conventions, design tokens, layer boundaries, and domain terms are enforced automatically by `bun run check:static` (`tooling/oxlint-plugin/`).
- When changing auth, HTTP routes, connectors, or agent tools, see [docs/security.md](docs/security.md), pass potential secrets through `redact`, and add refusal probes under `packages/engine/src/security/`.
- See [docs/adr/](docs/adr/) for recorded architectural constraints and rejected alternatives.
- Include a brief note in your PR describing how you verified the change.
