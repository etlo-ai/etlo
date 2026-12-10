# Connectors

A connector reads an API, file, website, or database and yields records. Every call runs in a subprocess (ADR 0002), and the runtime restricts network traffic strictly to the connector's declared `hosts` ([security.md](security.md)).

```mermaid
---
config:
  look: classic
---
flowchart LR
  subgraph BuiltIn["Built-in"]
    B1("demo · csv")
    B2("postgres")
  end

  subgraph Declarative["Declarative"]
    D1("HTTP spec")
    D2("Browser spec")
    D3("Stream script")
  end

  BuiltIn --> Sub("Subprocess")
  Declarative --> Sub
  Sub -->|"IPC batches"| Engine("Engine → DuckDB")
```

## Built-in connectors

Live in `packages/connectors/`: `demo`, `csv`, and `postgres` (database connectors stay built-in per ADR 0022).

### Postgres

Reads tables from Postgres 14+ over `ctx.dial` (`pg` + `pg-copy-streams`). CockroachDB, Redshift, YugabyteDB, and Postgres < 14 are refused by name.

- **Connection & security:** accepts a pasted connection string (`@etlo/connector-sdk/connection-string`, refusing file-path params like `sslrootcert`/`passfile`), supports TLS (`TLS_FIELDS`: Verified with system + bundled RDS/Supabase CAs, Encrypted unverified, or Off for local/tunnel) and SSH tunnels (`TUNNEL_FIELDS` + `BASTION_HOST`, key file / SSH agent / password, 15 s keepalives). See [security.md](security.md) for host-key trust and confirmation rules.
- **Sessions:** read-only (`default_transaction_read_only`), `application_name = Etlo`, `row_security = off`, UTC + ISO dates, 30 s catalog timeout, 1 h read timeout, 10 s lock timeout, 1 min idle-in-transaction timeout. Stopping a sync cancels the running query on a second connection within a 2 s dial grace window.
- **Table picker & cursors:** `tables(ctx)` returns schema, name, kind, estimated size, read privilege, primary key, and integer/timestamp cursor candidates (folding partitions into their parent). Only selected tables (`config.tables`) sync.
- **Reading modes:**
  - **By query:** keyed tables stream via `COPY (...) TO STDOUT` in resumable key-ordered chunks (`1,000 → 100,000` rows, `snapshot.ts`); keyless tables and views read whole and replace. Tables with a cursor column (`config.cursors`) run incremental reads (`incremental.ts`) with lookback (10 min timestamp / 1,000 int) plus a **scheduled snapshot** every 7 days by default (`config.snapshotDays`, or `"off"`).
  - **By logical replication:** `sourceRead` (`changes: "replication"`), bounded runs on an approved slot/publication ([sync.md#logical-replication](sync.md#logical-replication)).
- **Type mapping (`column-types.ts`):** integers → `BIGINT`, floats → `DOUBLE`, `timestamptz`/`timestamp` → UTC `TIMESTAMP`, `numeric(p,s)` → `DECIMAL(p,s)` (unbounded → `DECIMAL(38,9)`), `money` → `DECIMAL(19,2)`, `bytea` → `BLOB`, arrays/ranges/composites/geometric/`hstore` → `JSON`, domains → base type, unknown types → `VARCHAR`.
- **Staged connection test (`POST /api/sources/test`):** checks DNS → port (or bastion → host key → SSH auth → forward) → TLS → login → database → server version → table permissions → replication readiness, stopping at the first failure.
- **Live tests:** `bun run test:postgres` runs `packages/engine/src/testing/postgres/*.live.test.ts` against Docker Postgres containers using `packages/connectors/src/postgres/test-authority/`.

## Declarative format

`packages/connector-sdk/src/declarative/spec.ts` is the source of truth (Zod schema with descriptions on every field). Expressions use JSONata (ADR 0001, ADR 0003); each stream's JSON Schema defines its DuckDB tables ([sync.md#tables](sync.md#tables)).

```mermaid
---
config:
  look: classic
---
flowchart LR
  P("Partitions") --> E("Export job")
  E --> Pag("Paged JSON")
  E --> File("File stream")
  E --> Script("Stream script")
  Pag --> Map("Map & cursor")
  File --> Map
  Script --> Map
```

### Core mechanisms

| Mechanism | Purpose | Key behavior |
|---|---|---|
| **Partitions** | Fan out reads per repo, project, org, or parent record | `list`, `parent`, or `union` (deduplicated); `hidden: true` parents drive children without creating a table; `changedOnly` skips unchanged parents |
| **Dynamic schemas (`schemaFrom`)** | APIs with per-account custom fields (ADR 0031) | Runs at `discover()` from a hidden metadata stream or config expression; merges onto static `schema.properties`, pins warehouse names across syncs, defaults to `onShapeChange: "read-again"` |
| **Column evolution (`schemaDrift: "evolve"`)** | Schemaless APIs, spreadsheets, arbitrary exports (ADR 0031) | Infers and adds columns on first non-null value (nested objects/arrays → `JSON`), widens evolved columns only along a fixed lattice, caps at 500 columns (overflow → `_extra`) |
| **Stream templates & `structured_list`** | Dynamic table lists or custom report builders (ADR 0031) | Instantiated at `discover()` from a hidden stream (`defaultSelected` opt-in/out) or repeatable structured config setting with live sub-field option pickers |
| **File streams (`file`)** | Bulk file endpoints instead of paginated JSON (ADR 0030) | `jsonl`, `csv`/TSV, `xml` (XXE/DTD disabled), `json_array`; auto-unpacks gzip and size-capped spooled ZIPs (`entry` glob); supports single `url` or multi-file `urls`; streams 1,000-record pages; refreshes expired pre-signed URLs once on pre-first-byte `401`/`403` |
| **Export jobs (`export`)** | Async create → poll → download/paginate APIs (ADR 0030) | Runs once per partition/window, checkpoints in-flight `jobId` within `ttl`, notifies stall watchdog, composes with `file` (2-step), `path` + `file` (3-step), or `path` + `pagination` |
| **Stream scripts (`<stream>.js`)** | Bespoke request order the spec cannot express (ADR 0015) | Async generator using Etlo's `request()` and `file()` (no secrets exposed; keeps host check, auth, retries, archive caps, trace); project-only — refused by community publish and browser transport |
| **Response rules & rate limits** | API-specific retry/skip/fail handling | Reacts to status/body (`retry`, `skip`, `skipStream`, `fail`) honoring `Retry-After` / reset headers; rate limiting spaces requests proactively |

### Agent format reference

The in-app agent loads the format on demand via `connector_reference` (`reference.ts`: core + per-topic sections) instead of keeping it in the system prompt. Every response carries a `format` hash, and `save_connector` / `save_stream` refuse writes without the current hash.

To add a declarative capability: add the field with `.describe(...)` in `spec.ts`, wire it into `declarative/read-run.ts` (`request-builder.ts`, `record-mapper.ts`, `interpreter.ts`), and add tests.

## Where connectors come from

- **Community:** published from the app or CLI to the hosted R2 bucket ([releasing.md#the-community](releasing.md#the-community)). Adding one copies its spec into the project with `added-from.json` (ADR 0005); updates are offered until the copy is edited locally. Adding a connector whose `id` already exists in the project is refused.
- **Agent:** reads API docs, writes `connector.json`, and verifies with `test_connector` (runs live discovery, fetches sample pages per stream, checks pagination, empty/evolved columns, misfits, and dynamic keys/cursors). Credentials are entered in forms and never sent to the model.
