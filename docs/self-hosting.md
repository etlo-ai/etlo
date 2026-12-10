# Self-hosting & Deployment Modes

Etlo runs from one codebase in three modes: **local** (desktop sidecar), **LAN** (shared over a local network or Tailscale), and **self-hosted** (Docker behind a reverse proxy). Self-hosting files live in [`deploy/`](../deploy/).

```mermaid
---
config:
  look: classic
---
flowchart LR
  subgraph Local["Local (Desktop)"]
    LUI("Desktop app") -->|"Launch token"| LE("Sidecar engine")
    LMCP("AI client") -->|"MCP token"| LE
  end

  subgraph Served["LAN / Self-hosted (--auth)"]
    SUI("Web or Desktop") -->|"HTTPS"| Proxy("Caddy / Proxy")
    SMCP("AI client") -->|"MCP token"| Proxy
    Proxy --> SE("Served engine")
    SE --> WS("Workspaces")
  end
```

## Modes & roles

| Mode | Auth | Workspaces | File access | Networking |
|---|---|---|---|---|
| **Local** | Per-launch bearer token | One | Process disk | `127.0.0.1` only |
| **LAN / Tailscale** | Better Auth accounts (`--auth`) | One or many | Workspace `uploads/` | LAN / tailnet (`_etlo._tcp` or Tailscale) |
| **Self-hosted** | Better Auth accounts (`--auth`) | One or many | Workspace `uploads/` | Reverse proxy for TLS (engine never terminates TLS) |

| Role | Can do |
|---|---|
| `viewer` | Read dashboards, tables, metrics, and read-only MCP |
| `member` | Edit dashboards, models, and metrics; chat with the in-app agent |
| `admin` | Manage sources, connectors, secrets, schedules, members, and invitations |
| `owner` | Manage owner roles and remove owners |

## Quick start (Docker Compose)

1. Copy the env template and set your domain:
   ```sh
   cp deploy/.env.example deploy/.env
   # Set DOMAIN (must resolve to this host with ports 80/443 open for automatic Caddy HTTPS)
   ```
2. Start the stack (`docker compose -f deploy/compose.yaml up -d` or `bun run docker:up`). The engine generates `/data/secrets.key` — **back it up**, because secrets and encrypted warehouses cannot be opened without it.
3. Read the one-time setup token from `docker compose -f deploy/compose.yaml logs engine` (the one secret Etlo intentionally logs; [ADR 0017](adr/0017-the-setup-token-is-the-one-secret-the-engine-logs.md)).
4. Open `https://$DOMAIN` and claim the **owner** account with that token (sign-up closes immediately once an owner exists).
5. Add your AI provider key in **Settings → Agent** and invite teammates from **Settings → Members**.

## Key environment variables

| Variable | Purpose |
|---|---|
| `WORKSPACES` | Comma-separated `<id>=<path>` list (e.g. `team=/workspaces/team,sales=/workspaces/sales`), served at `/w/<id>/` with `/` pointing to the first |
| `ORIGINS` | Allowed browser origins (must include every hostname/URL users open, including Tailscale/LAN names) |
| `TRUSTED_PROXIES` | Proxy IP/CIDR whose `X-Forwarded-For` is trusted for per-client sign-in rate limits (`172.28.0.0/24` in Compose) |
| `INSECURE_COOKIES` | Set `1` only for plain HTTP on a trusted LAN/tailnet (prefer HTTPS to prevent cross-port cookie overwrites) |
| `ETLO_MEMORY_LIMIT` | Memory budget divided across workspaces |
| `ETLO_LOG_LEVEL` | Engine log verbosity (e.g. `debug`) |

## Tailscale & other reverse proxies

- **Tailscale HTTPS (recommended):** Either run `tailscale serve --bg 4317` (publishing the engine only on `127.0.0.1:4317` and removing Caddy, with `ORIGINS=https://<host>.ts.net`), or generate certs with `tailscale cert` and mount them into Caddy.
- **Plain HTTP on tailnet:** Set `DOMAIN=http://<host>.ts.net`, `ORIGINS=http://<host>.ts.net`, and `INSECURE_COOKIES=1`.
- **Custom reverse proxies (nginx, Traefik):** Disable response buffering and raise read timeouts on the three streaming paths (`GET .../api/events`, `POST .../api/chat`, `POST .../api/connectors/:id/test`). For nginx: `proxy_buffering off; proxy_read_timeout 1h; proxy_http_version 1.1;`. Always set `TRUSTED_PROXIES` so failed sign-ins rate-limit per client instead of locking out everyone.

## Backups, upgrades & health

- **Back up `/data`** (`secrets.key`, `secrets.json`, `auth.sqlite` — stop the engine before copying SQLite files directly, and store `secrets.key` separately or encrypted).
- **Back up each workspace** as a git bundle (warehouses rebuild by resyncing; copy unversioned `uploads/` separately):
  ```sh
  docker compose -f deploy/compose.yaml exec engine \
    sh -c 'cd /workspaces/team && git bundle create - --all' > team-$(date +%F).bundle
  ```
- **Upgrades:** Bump `ETLO_IMAGE` (or `docker compose build`) and run `docker compose up -d`. Auth migrations run on open; downgrades are unsupported — back up first.
- **Health:** `GET /api/version` (container health check) and `docker compose -f deploy/compose.yaml logs -f engine`.
