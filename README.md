<p align="center">
  <img src="apps/desktop/resources/icon.png" width="96" alt="Etlo" />
</p>

<h1 align="center">Etlo</h1>

<p align="center">
  <strong>Local-first BI and analytics built by an agent.</strong>
</p>

<p align="center">
  <a href="https://github.com/etlo-ai/etlo/releases"><strong>Download</strong></a> ·
  <a href="https://etlo.ai">Website</a> ·
  <a href="#docs">Docs</a> ·
  <a href="LICENSE">MIT License</a>
</p>

<p align="center">
  <img src="docs/assets/hero.png" alt="Etlo desktop app showing a dashboard, live values, KPI cards, and revenue chart" width="100%" />
</p>

Describe what you want to understand and Etlo's agent connects your tools and databases into DuckDB on your machine,
writes new connectors when none exist, transforms the data in SQL, and builds instant cached dashboards — all as
plain, versioned files you can inspect, edit, or undo.

> [!NOTE]
> Etlo is in early alpha (`0.1.x`). The core local workflow works day-to-day, while workspace schemas, connector
> formats, and APIs may still change between releases.

## Highlights

- **In-app agent:** Builds sources, connectors, SQL models, metrics, and dashboards from plain language — running and
  verifying every query before saving. Works with an Anthropic or OpenAI API key, or your Claude or ChatGPT plan.
- **Local DuckDB warehouse:** Syncs Postgres (snapshot, cursor, or logical replication), CSVs, REST/GraphQL APIs,
  websites, and community connectors into an encrypted DuckDB database on your machine.
- **Fast interactive dashboards:** Cached widget results, cross-filtering, linked filters, an Explore view,
  click-through to underlying rows, live numbers inside Markdown notes, and customizable themes.
- **Governed SQL & lineage:** Plain `.sql` models, model checks, metric definitions, and an interactive table and
  column lineage graph.
- **Read-only MCP server:** Connect Claude Desktop, Claude Code, Codex, or Cursor directly to your local warehouse,
  models, dashboards, and metrics.
- **Git-backed workspace:** Everything lives as plain files (`sources/`, `connectors/`, `models/`, `dashboards/`) in a
  local git repo — every agent turn is one commit you can inspect or undo.

## Get started

Requires [Bun](https://bun.sh) and Node.js >= 22.18.

```sh
git clone https://github.com/etlo-ai/etlo.git
cd etlo
bun install
bun run dev        # desktop app + engine sidecar
```

On first run, Etlo seeds a demo source, two models, and a sales dashboard in
`~/Library/Application Support/Etlo/workspace` (`ETLO_WORKSPACE` overrides it).

- **macOS app:** Prebuilt releases are published on [GitHub Releases](https://github.com/etlo-ai/etlo/releases).
- **Share locally:** Turn on sharing in **Settings > Sharing** to connect over Tailscale or LAN.
- **Self-host:** Run one engine in Docker with accounts and multiple workspaces — see
  [docs/self-hosting.md](docs/self-hosting.md).

## How data flows

1. **Sync:** Connectors stream records and checkpoints into DuckDB in batches; checkpoints save only after data commits.
2. **Revisions:** Each stream table is fingerprinted after sync so revisions advance only when data actually changes.
3. **Models:** `models/<name>.sql` builds `models.<name>`, rebuilding only when its SQL or an upstream table changes.
4. **Widgets:** Results cache by SQL, upstream revisions, and filter values — opening a dashboard is a cache read.

Edit any workspace file by hand and the next load picks it up.

## Your data

- **Local by default:** Synced data, models, and dashboards stay on your machine. On desktop, DuckDB is encrypted at
  rest and credentials live in an encrypted file whose key stays in your OS credential store.
- **Credentials stay private:** The agent sends table names, query results, and API docs to your chosen model provider,
  never credentials — secrets are entered in forms only.
- **Locked-down execution:** Connectors reach only declared hosts (or private hosts you explicitly confirm on desktop).
  SQL cannot read local files or URLs.

See [docs/security.md](docs/security.md) for the full threat model and boundaries.

## Architecture

```mermaid
---
config:
  look: classic
---
flowchart LR
  UI("Client") -->|"HTTP + SSE"| Engine("Engine")
  Engine --> DuckDB("warehouse.duckdb")
  Engine --> Meta("meta.sqlite")
  Engine --> Files("Git workspace")
  Engine -->|"IPC"| Conn("Connectors")
  Engine <-->|"Tools"| Agent("In-app agent")
```

```
apps/desktop           Electron shell and React UI
apps/community         Community Cloudflare Worker and publish commands
packages/engine        Sync runtime, DuckDB, models, widget cache, HTTP API, scheduler, agent, MCP
packages/connector-sdk Connector contract, declarative format, and interpreter
packages/connectors    Built-in connectors (demo, csv, postgres)
packages/charts        Headless SVG chart scales, layout, hit-testing, and morph math
packages/calendar      Timezone-aware calendar periods and presets
packages/theme         Theme model, color roles, built-in themes, and readability solver
packages/live-value    Live value Markdown grammar shared by the engine and desktop app
deploy/                Docker image and Compose setup for self-hosting
docs/                  Reference documentation and architecture decisions
```

## Development

```sh
bun run check:static   # typecheck, lint, format check, and knip
bun run check          # static checks + full test suite
bun run fix            # auto-format and apply lint fixes
bun run package        # local macOS .app, .dmg, and .zip build
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for isolated dev starts, Postgres and Electron test suites, and conventions.

## Docs

- [Dashboards](docs/dashboards.md) — blocks, widget types, layout, and filters
- [Sync](docs/sync.md) — stream modes, tables, memory limits, and logs
- [Connectors](docs/connectors.md) — declarative format and community connectors
- [Security](docs/security.md) — threat model, sandboxing, and boundaries
- [Self-hosting](docs/self-hosting.md) & [Deployment modes](docs/deployment-modes.md)
- [CI & PR workflow](docs/ci.md) — GitHub Actions gates and nightly verification

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Etlo is released
under the [MIT License](LICENSE).
