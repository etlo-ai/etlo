# Security

The agent reads untrusted data (synced records, API responses, web pages), so the engine assumes it can be prompt-injected into anything its tools allow and enforces hard boundaries in code. Security probes live in `packages/engine/src/security/`.

```mermaid
---
config:
  look: classic
---
flowchart LR
  Untrusted("Untrusted data") --> Agent("In-app agent")
  Agent -->|"Scoped tools"| Engine("Engine")
  User("User forms") -->|"Approvals"| Secrets("Secrets store")
  MCP("MCP client") -->|"Read-only"| Engine
  Engine -->|"SELECT-only"| DuckDB("DuckDB")
  Engine --> Sub("Subprocess")
  Secrets -.-> Sub
  Sub -->|"DNS-pinned"| Net("Declared hosts")
```

## Core invariants

| Boundary | Guarantee |
|---|---|
| **SQL & DuckDB** | `enable_external_access = false`, extension autoload off, configuration locked (`read_csv`, `ATTACH`, `INSTALL` fail). User/agent queries are `SELECT`-only (30 s timeout; model builds 10 min). |
| **Warehouse at rest** | Encrypted via DuckDB AES-256-GCM using a key derived from the secrets key (`WAREHOUSE_STORAGE_VERSION` pinned in `db/duckdb.ts`). Unreadable files are quarantined as `warehouse.duckdb.unreadable-<ts>` and resynced. `meta.sqlite` holds cached results unencrypted. |
| **Secrets & masking** | Stored in `secrets.json.enc` (key in OS keychain on desktop, `--secrets-key-file` in served mode). Bound per source to its declared hosts/ports. `redact` masks secrets (raw, URL-encoded, JSON-escaped, derived auth headers, URI user-info passwords, `password=` pairs) before logs, errors, UI, or agent outputs. |
| **Network & SSRF** | `guardedFetch` and `ctx.dial` resolve DNS, block private/loopback/metadata IPs, and connect to the verified IP on every redirect hop. Requests stay within declared `hosts`. |
| **User-only approvals** | Agent tools and project files cannot set file paths, `confirmedHosts`, `acceptedHostKeys`, `_replication`, `scriptHosts`, or `approvedPosts` — all live in the encrypted credentials store and require user confirmation in UI forms. |
| **Undo** | Writes only inside workspace folders, never through symlinks. |

## Network, redirects, and database dials

- **Origin-scoped auth & redirects:** auth headers, spec headers, and POST `auth.extra.body` go only to the base URL's origin. Cross-origin redirects strip everything except `accept`, `accept-encoding`, `accept-language`, `content-type`, and `user-agent`. Redirects that preserve a body across origins, or replay a single-use stream body, are refused. `301`/`302` after POST and `303` become bodyless GETs; `307`/`308` preserve method/body same-origin.
- **Typed hosts & `ctx.dial`:** hosts entered in settings require explicit user save (`confirmedHosts` in credentials; failed tests save nothing). Desktop allows confirmed private hosts; served engines allow public hosts only. Database connectors must use `ctx.dial` (enforced by `etlo/connector-dials`, ADR 0022), trusting OS CAs alongside Bun's (`NODE_USE_SYSTEM_CA`).
- **SSH tunnels:** bastion `host:port` is confirmed alongside the database; served engines require a public bastion. Host keys are verified on every connect against user-accepted SHA-256 fingerprints (`_hostKeys`); unknown or changed keys halt syncs. Key passphrases and bastion passwords are masked secrets.
- **TLS (`@etlo/connector-sdk/tls`):** `Verified` (default: system CAs + bundled RDS/Supabase CAs or user CA file), `Encrypted, not verified` (explicit opt-in), or `Off` (local host or SSH tunnel only — refused elsewhere). Pasted connection-string `sslmode` maps strictly to these three.
- **File paths:** the agent cannot set path fields or add connectors with required paths. Served engines confine paths to workspace `uploads/` and never fall back to the host's `SSH_AUTH_SOCK`.

## Postgres read-only & logical replication

- Postgres sessions run in read-only transactions (except `txid_current()` when noting a WAL position on idle servers).
- Logical replication publication/slot DDL (`CREATE`/`ALTER`/`DROP`) requires explicit user approval stored in credentials (`_replication`), bound to validated `etlo_*` names unique per source.
- Changing host, port, database, or tunnel drops the old slot/publication and withdraws approval; deleting the source or disabling replication runs the approved drop statements before deleting credentials (reporting any unreachable leftovers with drop SQL).
- Etlo refuses to create a slot on uncapped servers (ADR 0023) and drops the slot if the server removes its WAL retention limit or no tables remain followed.

## Engine API and MCP server

- **Engine API:** binds `127.0.0.1` with a per-launch token locally, or uses Better Auth + role checks in served mode ([deployment-modes.md](deployment-modes.md)).
- **Read-only MCP (`/mcp`, `/w/<id>/mcp`):** exposes an explicit allowlist of 10 read-only tools (`get_workspace_context`, `list_tables`, `sync_status`, `get_model`, `get_dashboard`, `query_widget`, `run_query`, `get_lineage`, `list_metrics`, `query_metric`) running as `viewer`. `run_query` validates a single `SELECT` via DuckDB AST and blocks `_sync` schemas; `query_widget`, `query_metric`, and `run_query` results include a freshness/health trust envelope.
- **MCP access tokens (ADR 0025):** 256-bit `etlo_mcp_` tokens stored as SHA-256 hashes in `meta.sqlite` (constant-time compare, shown once at creation with `no-store`). Accepted only in `Authorization: Bearer` (never query strings) with `Host`/`Origin` checks and HTTPS/tailnet/loopback enforcement (or `--auth-insecure-cookies` on LAN). Never work on `/api/*`; session/launch tokens never work on `/mcp`. Served mode re-checks live user membership and role on every request.
- **Desktop listener & stdio proxy:** desktop enables a dedicated `127.0.0.1:4324` (`ETLO_MCP_PORT`) listener. `etlo-engine mcp-proxy` reads tokens only from `ETLO_MCP_TOKEN` or `ETLO_MCP_TOKEN_FILE` (refusing CLI argv tokens).

## Desktop window & website connectors

- **App window:** sandboxed renderer; external links open in the OS browser. Remote engines render in a separate sandboxed view with no preload bridge (receiving only theme CSS variables from outside).
- **Browser transport:** each website sync runs in a hidden, sandboxed Electron view with no preload, destroyed when the sync ends. All traffic routes through the app's DNS-pinning proxy enforcing declared `hosts` and public-IP rules. Third-party media/styles/fonts are blocked; external scripts require user-confirmed `scriptHosts`; only GET and user-approved stream POSTs (plus CORS preflight) are allowed (`bun run test:electron` probes these).
- **Website sessions & inspection:** sessions live in encrypted Electron partitions (never in the workspace); the user signs in directly (Etlo never stores or types site passwords or solves CAPTCHAs); cookie values (≥8 chars) are masked in all host outputs. Agent site inspection (`admin` only) runs visible beside the app, never fills forms or submits buttons, and strips/masks auth headers and credentials.

## Not covered

- The in-app agent executes its allowed tools without per-call user prompts.
- On desktop, a user-confirmed private host is fetched/dialed by hostname without an IP blocklist check.
- A connector subprocess is crash/memory isolation, not a hostile-code sandbox ([ADR 0002](adr/0002-connector-calls-run-in-a-subprocess.md), [ADR 0015](adr/0015-a-stream-script-sends-one-streams-requests-unboxed.md)).
- Served engines on plain HTTP (`--auth-insecure-cookies`) allow same-site cookie setting from sibling ports/hosts; use HTTPS to close this ([deployment-modes.md#cookies-bearer-and-csrf](deployment-modes.md#cookies-bearer-and-csrf)).
