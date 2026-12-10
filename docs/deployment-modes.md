# Deployment modes and authentication

Etlo runs from one codebase in three modes: **local** (desktop sidecar), **LAN** (shared on a local network or Tailscale tailnet), and **self-hosted** (Docker behind a reverse proxy; see [self-hosting.md](self-hosting.md)). LAN and self-hosted share the same **served** mode (`--auth`) with different networking defaults.

```mermaid
---
config:
  look: classic
---
flowchart LR
  subgraph Local["Local"]
    LUI("Desktop app") -->|"Launch token"| LE("Sidecar engine")
    LMCP("AI client") -->|"MCP token"| LE
  end

  subgraph Served["LAN or Self-hosted (--auth)"]
    SUI("Web or Desktop") -->|"HTTPS"| Proxy("Reverse proxy")
    SMCP("AI client") -->|"MCP token"| Proxy
    Proxy --> SE("Served engine")
    SE --> WS("Workspaces")
  end
```

## One mechanism, many configurations

A deployment mode is a choice at each named seam — never `if (lan)` or `if (selfHosted)` scattered through the engine:

| Seam | Implementations |
|---|---|
| Listener | `127.0.0.1` · tailnet address · all interfaces (behind proxy) |
| `Authenticator` | per-launch token (local) · Better Auth cookie or bearer session (served) |
| `MetaStore` | SQLite (`meta.sqlite` per workspace) |
| `Warehouse` | DuckDB (`warehouse.duckdb`, encrypted with derived secrets key) |
| `SecretStore` | `secrets.json.enc`, key from OS credential store (local) or `--secrets-key-file` (served) |
| `ConnectorLauncher` | subprocess per run, test, or check (ADR 0002) |
| `Scheduler` | in-process ticker |

## Modes at a glance

| | Local | LAN | Self-hosted |
|---|---|---|---|
| Who runs it | Desktop app (sidecar) | Desktop share (port 4323) or CLI on a LAN/tailnet host | Docker behind Caddy/nginx/Traefik |
| Identity | OS user (`owner`), no sign-in | Better Auth (`auth.sqlite`) | Better Auth (`auth.sqlite`) |
| Workspaces / process | 1 | 1 or more (`/w/<id>/api/...`) | 1 or more (`/w/<id>/api/...`) |
| Secrets key | Electron `safeStorage` (via stdin) | `--secrets-key-file` (0600) or desktop `safeStorage` | `--secrets-key-file` (e.g. `/run/secrets`) |
| File-path settings | Local filesystem | Confined to workspace `uploads/` | Confined to workspace `uploads/` |

## Workspaces and multi-user rules

- **Workspace vs cache:** a workspace is its git-tracked project (`sources/`, `models/`, `dashboards/`, `connectors/`), `secrets.json.enc`, and `meta.sqlite`. `warehouse.duckdb` is a rebuildable cache (losing it costs a full resync since checkpoints live in `_sync.stream_state`).
- **Permissions live on `Engine` and the agent:** routes in `api.ts` declare the required permission for fast 403s, and `Engine` enforces it on every operation (including agent tool calls). `createAgent(principal, ...)` omits admin tools for `member` principals.
- **Serialized agent turns:** one agent turn runs at a time per workspace so git commits and turn-level undo never interleave two users' edits. Direct layout/block saves use `If-Match: <head commit>` (409 on conflict).
- **Authorship & undo:** git commits carry the principal as author; `sync_runs.started_by` and `turns` track runs and token usage. Undoing a commit requires the highest permission of any path it touched (`sources/` and `connectors/` require `admin`).
- **Provider keys:** stored per workspace (`_app` scope) in served mode; the `turns` table tracks per-user usage.

## Authorization and roles

Every `Authenticator` produces a mode-agnostic `Principal`: `{ subject: { id, name }, role: 'viewer' | 'member' | 'admin' | 'owner' }`.

| Permission | viewer | member | admin | owner |
|---|---|---|---|---|
| Read dashboards, tables, SQL (`SELECT`), run & change history | ✓ | ✓ | ✓ | ✓ |
| Edit dashboards & models, chat with agent (scoped tools), undo those commits | | ✓ | ✓ | ✓ |
| Manage sources, connectors, secrets, schedules, agent settings, members & invitations | | | ✓ | ✓ |
| Change owner roles, remove owners, delete workspace | | | | ✓ |

- A `viewer` can read the entire workspace warehouse (`SELECT`-only, 30 s timeout) and receives workspace SSE events (`GET .../events`).
- Invitations grant `viewer`, `member`, or `admin`. Members cannot change or remove their own role in Settings → Members.

## Authentication (Better Auth)

Served engines (`--auth`) mount Better Auth under `/auth/*` on `Bun.serve` backed by `auth.sqlite` (versioned SQL migrations in `packages/engine/src/auth/migrations.ts`), using its `organization`, `bearer`, and `admin` plugins.

- **Bootstrap:** first start prints a one-time setup token (or uses `--owner-email`) so no race exists to claim ownership; after owner setup, open sign-up closes and everyone joins via invitation (`POST /api/invitations/:id/accept`).
- **Removed members:** keep their Better Auth session so a re-invite works in one click, but are refused (403) and disconnected from SSE until re-invited.
- **Desktop sharing:** Settings → Engine toggles sharing on/off, restarting the sidecar with `--auth` (binding the tailnet IP when Tailscale is connected, or all interfaces with an "unencrypted" label otherwise). The host's desktop app continues using its launch token; remote desktop clients open the remote UI in a sandboxed view without preload.

### Cookies, bearer, and CSRF

- **Same-origin enforcement:** cookie sessions on `/w/<id>/api/*` require `Sec-Fetch-Site: same-origin|none` (or matching `Origin` / `x-requested-with` on plain HTTP LANs). Cookies are `SameSite=Lax` and `Secure` unless `--auth-insecure-cookies` is set.
- **Plain HTTP warning:** over plain HTTP (`--auth-insecure-cookies`), another port or sibling host on the same registrable domain can overwrite the session cookie; use HTTPS (`tailscale cert` + Caddy) to close this.
- **Bodies, CORS, CSP:** every JSON route requires `content-type: application/json`; CORS allowlist is empty unless `--dev` is set; served UI ships a strict CSP (`default-src 'self'`, no inline scripts, `connect-src 'self'`).
- **Bearer tokens:** accepted from non-browser clients (desktop app, CLI) via `Authorization: Bearer`.

## Networking, Tailscale, and MCP

- **TLS:** the engine never terminates TLS (`--tls` is not a flag); put Caddy/nginx/Traefik in front.
- **Long-lived endpoints:** `GET .../events`, `POST .../chat`, and `POST .../connectors/:id/test` disable request timeouts and send keepalives; reverse proxies must disable buffering and raise read timeouts ([self-hosting.md](self-hosting.md)).
- **Discovery:** LAN shares advertise `_etlo._tcp` via DNS-SD; Tailscale shares do not multicast and appear via `tailscale status --json` in Settings → Engine (requiring Tailscale on both machines, or Tailscale Funnel + Better Auth for external browsers).
- **MCP server:** read-only `/mcp` (or `/w/<id>/mcp`) authenticated exclusively with `etlo_mcp_` access tokens (ADR 0025, [security.md](security.md)). On desktop, enabling it starts a dedicated `127.0.0.1:4324` (`ETLO_MCP_PORT`) listener independent of sharing; Claude Desktop uses `etlo-engine mcp-proxy` over stdio.
