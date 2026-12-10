# Sync

A source (`sources/<id>.json`) syncs its connector's streams into DuckDB, one table per stream. Connector formats and mechanisms live in [connectors.md](connectors.md).

```mermaid
---
config:
  look: classic
---
flowchart LR
  Sub("Subprocess") -->|"IPC batches"| Norm("Normalize & type")
  Norm --> Stage("Stage table")
  Stage -->|"Commit"| Live("DuckDB + checkpoint")
  Live --> Post("Models & cache")
```

## Modes

Defaults: `merge` when a stream has a primary key; otherwise `overwrite` (snapshot) or `append` (incremental). Override per stream in `sources/<id>.json`:

```json
{ "id": "sales", "connector": "demo", "config": {},
  "streams": { "deal": { "mode": "append_history" }, "company": { "enabled": false } } }
```

| Mode | Behavior |
|---|---|
| `overwrite` | Re-reads whole stream and swaps in the new table on completion (drops `_deleted` and tombstones when `deletes: "remove"`) |
| `merge` | Upserts by primary key; deletes remove rows by default (`deletes: "remove"`, ADR 0027) or mark `_deleted = true` when opted in (`deletes: "mark"`) |
| `append` | Inserts new/changed records and drops unchanged repeats when keyed + named cursor; drops `_deleted` and tombstones when `deletes: "remove"` |
| `append_history` | Keeps every changed/deleted version (`_valid_from`, `_valid_to`, `_active`, `_deleted`); `<table>__current` exposes live rows |

- `merge` and `append_history` require a primary key; `append` requires an incremental stream. An incompatible mode fails only that stream.
- **Unchanged** (`append` / `append_history`): all columns equal (NULL = NULL) ignoring `_synced_at`, `_valid_from`, `_valid_to`, `_active`.

### Deletes, snapshots, and resyncs

- **Failed/stopped reads** mark nothing deleted; a failed `overwrite` keeps the old table.
- **Resumable snapshots:** snapshots in `merge`/`append_history` checkpoint progress and track seen keys (`_sync_stage."<source>-seen.<stream>"`); on completion, unseen rows are marked deleted and the checkpoint clears.
- **Scheduled snapshots:** incremental streams setting `snapshotEveryDays` run a full snapshot when due (`_sync.stream_snapshot`) to catch missed deletes, keeping their cursor checkpoint intact.
- **Tombstones (`_deleted: true`):** in `merge`, omitted fields preserve the previous value (from an earlier record in the same commit or the live row) so key-only deletes keep existing columns.
- **Removed partitions:** rows belonging to a removed list value are deleted on the next complete read (including child streams).
- **Mode changes & moved starts:** changing a mode rebuilds from a full read once nothing is skipped; moving `incremental.start` earlier re-reads from the new start once (moving later does nothing).
- **Manual resync (`POST /api/sources/:id/resync`):** clears the checkpoint and seen keys, records `_sync.stream_resync`, and reads the stream whole in its mode without emptying the table first.
- **Disabled streams** keep their table and cursor; re-enabling resumes from that cursor.

## A read for the whole source

Connectors whose tables must advance atomically declare `sourceRead` (selected by `chosenBy`, e.g. Postgres `changes: "replication"`, ADR 0023):

- **Single source checkpoint (`_sync.source_state`):** every checkpoint commits all tables' staged records + source state in one DuckDB transaction. Stopping/failing between checkpoints leaves every table at the last committed checkpoint.
- **Committed acks:** the engine notifies the connector only after each checkpoint commits (`committed`), so upstream cursors/slots never advance past DuckDB.
- **Per-table isolation & `missedChanges`:** a bad record (key misfit) fails only its table and marks `{ missed: 'changes' }` so the next run re-snapshots it. `missedChanges` also requests full snapshots for `overwrite` tables, due `snapshotEveryDays` tables, and `'read-again'` shape changes.
- **Snapshot framing:** `{ type: 'snapshot', stream, from: 'start' | 'checkpoint' }` + `{ type: 'snapshot-end', stream }` mark unseen rows deleted on the next commit.
- **Lifecycle calls:** `ready` checks prerequisites and returns statements requiring user approval (`approved`/`not-approved`, [security.md](security.md)); `cleanUp` drops approved upstream resources on delete or opt-out.

## Logical replication

Postgres sources with `changes: "replication"` run bounded catch-up syncs over an approved slot and publication (ADR 0023):

```mermaid
---
config:
  look: classic
---
flowchart LR
  Check("Readiness check") --> Snap("Snapshot")
  Snap --> Pos("Mark WAL position")
  Pos --> Stream("Stream WAL txns")
  Stream --> Commit("Commit to DuckDB")
  Commit --> Ack("Ack slot")
```

- **Readiness:** requires primary server (not standby), `wal_level = logical`, replication privilege + `txid_current()`, direct non-pooler connection, free slot/sender, and a WAL retention cap (`max_slot_wal_keep_size` or Postgres 18 `idle_replication_slot_timeout`).
- **Reading changes:** inserts/updates/deletes stream transaction-by-transaction; unchanged TOASTed values and generated columns are fetched by key in batches; cast columns (`money`, arrays, composites) reconstruct via `json_populate_record`; keepalives every 0.5 s advance the slot on quiet servers.
- **Table eligibility:** keyed tables with valid replica identity join the publication; keyless tables and `REPLICA IDENTITY NOTHING` tables stay out and snapshot every sync. Partitioned tables check leaf `relfilenode` changes (`pg_partition_tree`) to catch leaf truncates/detaches and keep a 7-day scheduled snapshot backstop.
- **Slot safety:** busy slots back off up to `wal_sender_timeout`; lost/invalidated slots recreate under the same approved name and re-snapshot all tables; if the server removes its WAL retention cap or no tables remain followed, Etlo drops the slot immediately so it cannot fill disk. Deleting/moving the source or disabling replication drops owned slot/publication (returning drop SQL for any unreachable leftovers).

## Failures, health, and status

Streams fail independently (unless `sourceRead` fails globally). A failed parent skips its children; a run is `partial` if some streams succeeded and `failed` if none did.

- **Stream records (`stream_records`, ADR 0009):** track last success, consecutive failures, latest error kind (`repair`, `sign-in`), and held-out status across run pruning.
- **Held out:** triggered by a `repair` failure or 3 consecutive failures over ≥24 h (excluding sign-in failures). Scheduled syncs skip held-out streams and their children; manual Sync now still runs them.
- **Fix with agent (`GET /api/sources/:id/repair?stream=`):** offered on fixable project connectors (ADR 0005), opening a chat seeded with the error and masked failed requests to patch the stream via `save_stream`.

### Stream health

| Health | Meaning |
|---|---|
| **new** | No success or failure yet |
| **fresh** | No failure since last success |
| **behind** | Failed since last success (or skipped under a behind parent) |
| **needs you** | Held out (or skipped under a held-out parent) |
| **off** | Disabled in source settings |

### Source status

Evaluated in order (`sourceStateOf` in `sync/source-state.ts`, first match wins): `syncing` → `needs desktop app / schedule paused` → `sign in again` → `never synced` → `stopped / stalled / interrupted` → `N tables need you` → `partly synced` → `sync failed` → `synced N ago`.

## Tables

Every stream normalizes via `normalizeStream` (`packages/connector-sdk/src/normalize.ts`):

- **Shape:** singular table names, snake_case columns, objects flattened up to 3 levels, schema-described arrays split into child tables `<stream>_<singular>` keyed by parent key, schemaless JSON kept as `JSON`. Every table carries `_synced_at`; `_deleted` appears only in `append_history`, legacy sources, or `deletes: "mark"`. Dropped columns stay nullable so downstream models keep working.
- **Misfits:** values or shapes that don't fit their column land as `NULL` and record a `Misfit` entry in `_sync_errors`.
- **Keys:** a key value that fails typing or leaves all key columns `NULL` **fails the stream** in every mode (keeping the existing table) so bad keys never silently merge into one row.

### Column types

| Type | Accepts | Stored as |
|---|---|---|
| `VARCHAR` | Text or stringified value | `VARCHAR` |
| `BIGINT` | Integer or decimal text (rounds half away from zero); exact >2^53 snowflakes | `BIGINT` |
| `DOUBLE` | Number or decimal text (rejects inexact >2^53 integers) | `DOUBLE` |
| `BOOLEAN` | `true`/`false`, `1`/`0`, `t`/`f`, `yes`/`no`, `y`/`n` | `BOOLEAN` |
| `TIMESTAMP` | ISO 8601 (zoneless = UTC), Unix s/ms, or zoned date text | `TIMESTAMP` (UTC, μs) |
| `DATE` | Instant or date | `DATE` (UTC day) |
| `JSON` | Any JSON value | `JSON` |
| `DECIMAL(p,s)` | Exact digits (`p` 1–38, `s` scale; parsed without float; key overflow = misfit) | `DECIMAL(p,s)` |
| `UUID` | 8-4-4-4-12 hex (with/without hyphens or braces) | `UUID` |
| `BLOB` | `Uint8Array` or `\x` hex text | `BLOB` |
| `TIME` | `HH:MM[:SS[.ffffff]]` (`00:00`–`24:00`, no offset) | `TIME` (μs) |

Declarative JSON Schema maps to the first 7 types; built-in connectors use all 11. Declared columns never silently widen (except evolved columns under `schemaDrift: "evolve"`); one `overwrite` sync rebuilds with new types.

### When the source's shape changes

- Streams declaring `onShapeChange: 'read-again'` (database tables, `schemaFrom`) rebuild from a full snapshot when a column type or primary key changes (old table/checkpoint stay until completion; `append`/`append_history` keep existing tables).
- Connectors reporting `sourceNames` receive landed warehouse names (`DiscoverRequest.landed`, `_sync.stream_names`) so renamed/dropped upstream tables and columns never collide with existing warehouse names.
- Unavailable streams fail alone with their error; stream names containing a source secret fail the run before reading.

## Limits & logs

- **Memory & commits:** IPC batches cap at 8 MB / 10,000 rows (max 2 in flight); streams commit every 16 MB / 10 s; connector subprocesses cap at 2 GB each.
- **Stalls:** 10 min with no progress fails the stream (restarting the subprocess for the next stream) or marks the run `stalled` outside a stream (3 stalls pause the schedule).
- **Concurrency:** up to `ETLO_MAX_SYNCS` concurrent syncs engine-wide (rest queued); website syncs run one at a time per workspace.

| Env var | Purpose | Default |
|---|---|---|
| `ETLO_MEMORY_LIMIT` | DuckDB buffer memory across warehouses | 80% of RAM |
| `ETLO_TEMP_DIRECTORY` | DuckDB spill directory | `warehouse.duckdb.tmp` |
| `ETLO_THREADS` | DuckDB thread count | `min(CPU count, 4)` (or scaled by `ETLO_MEMORY_LIMIT`) |
| `ETLO_PLAIN_WAREHOUSE` | `1` disables warehouse encryption | unset |
| `ETLO_MAX_SYNCS` | Max concurrent syncs across workspaces | `4` |
| `ETLO_LOG_LEVEL` | `debug`, `info`, `warn`, or `error` (stderr / `logs/engine.log`, see [debugging.md](debugging.md)) | `info` |
