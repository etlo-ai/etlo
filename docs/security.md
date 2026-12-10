# Security

The in-app agent reads untrusted data (synced records, API responses, web pages), so Etlo assumes it can be prompt-injected into anything its tools allow and enforces hard boundaries in code. Executable security probes live in [`packages/engine/src/security/`](../packages/engine/src/security/).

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
| **Warehouse at rest** | Encrypted via DuckDB AES-256-GCM with a key derived from the secrets key (OS keychain on desktop, `--secrets-key-file` in served mode). `meta.sqlite` holds cached results unencrypted. |
| **Secrets & redaction** | Stored in `secrets.json.enc` and bound per source to declared hosts/ports. `redact` masks secrets (raw, URL-encoded, JSON-escaped, auth headers, URI user-info passwords, `password=` pairs) before logs, errors, UI, or agent outputs. |
| **Network & SSRF** | `guardedFetch` and `ctx.dial` resolve DNS, block private/loopback/metadata IPs, and pin the verified IP on every redirect hop. Auth headers/bodies stay origin-scoped; cross-origin redirects strip sensitive headers. |
| **User-only approvals** | Agent tools and project files cannot set file paths, `confirmedHosts`, `acceptedHostKeys`, `_replication`, `scriptHosts`, or `approvedPosts` — all live in encrypted credentials and require explicit confirmation in UI forms. Served engines confine file paths to workspace `uploads/`. |
| **Database connectors** | Built-in drivers dial exclusively through `ctx.dial` (enforced by `etlo/connector-dials`). Postgres runs in read-only transactions; SSH host keys verify against user-accepted SHA-256 fingerprints; logical replication requires explicit user DDL approval and a server-side WAL cap ([ADR 0023](adr/0023-logical-replication-is-a-bounded-sync-run-on-a-slot-the-server-caps.md)). |
| **Read-only MCP** | `/mcp` exposes an explicit allowlist of read-only tools as `viewer`, AST-validated single `SELECT` (blocking `_sync`), authenticated only by SHA-256-hashed `etlo_mcp_` tokens that never work on `/api/*` ([ADR 0025](adr/0025-access-tokens-live-in-meta-sqlite-and-authenticate-only-the-mcp-server.md)). |
| **Desktop & website connectors** | Sandboxed Electron renderer; remote engines and website syncs run in separate sandboxed views with no preload. Website syncs route through a DNS-pinning proxy enforcing declared `hosts`, confirmed `scriptHosts`, and approved POSTs; sessions stay in encrypted partitions and cookie values (≥8 chars) are masked. |
| **Undo** | Writes only inside workspace folders, never through symlinks. |

## Explicit non-goals

- The in-app agent executes its allowed tools without per-call user prompts.
- On desktop, a user-confirmed private host is dialed/fetched by hostname without an IP blocklist check.
- Connector subprocesses provide crash and memory isolation, not a hostile-code sandbox ([ADR 0002](adr/0002-connector-calls-run-in-a-subprocess.md), [ADR 0015](adr/0015-a-stream-script-sends-one-streams-requests-unboxed.md)).
- Served engines over plain HTTP (`--auth-insecure-cookies`) allow sibling ports/hosts on the same domain to overwrite session cookies; put HTTPS in front to close this ([self-hosting.md](self-hosting.md)).
