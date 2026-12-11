import type { Database as Sqlite } from 'bun:sqlite'

const META_SCHEMA = `
  create table if not exists table_revisions (
    name text primary key, revision integer not null, fingerprint text not null,
    row_count integer not null, changed_at text not null);
  create table if not exists table_revision_changes (
    table_name text not null,
    revision integer not null,
    delta text not null,
    primary key (table_name, revision)
  );
  create table if not exists model_build_state (
    model text primary key,
    definition_key text not null,
    dep_revisions text not null,
    column_digests text not null
  );
  create table if not exists models (
    name text primary key, input_key text not null, built_at text not null,
    duration_ms integer not null, error text);
  create table if not exists model_check_runs (
    model text primary key,
    status text not null,
    ran_at text not null,
    duration_ms integer not null,
    held_live integer not null,
    sidecar_error text,
    checks text not null
  );
  create table if not exists sync_runs (
    id text primary key, source_id text not null, started_by text, started_at text not null,
    finished_at text, status text not null, error text, records integer not null, changed_tables text,
    warnings text, notes text, streams text, change_notes text, synced_connector text, synced_version text,
    peak_memory_bytes integer, failure text);
  create index if not exists sync_runs_source on sync_runs (source_id, started_at);
  create index if not exists sync_runs_latest on sync_runs (source_id, status, started_at);
  create index if not exists sync_runs_finished on sync_runs (source_id, started_at desc) where status <> 'running';
  create index if not exists sync_runs_running on sync_runs (id) where status = 'running';
  drop table if exists sync_traces;
  create table if not exists run_traces (
    run_id text primary key, source_id text not null, saved_at text not null, trace text not null);
  create index if not exists run_traces_source on run_traces (source_id, saved_at);
  create table if not exists stream_records (
    source_id text not null, stream text not null, last_succeeded_at text, failures_in_row integer not null,
    failing_since text, held_out integer not null, last_error text, last_failure text, skipped_under text,
    last_synced_records integer,
    primary key (source_id, stream));
  create table if not exists misfit_counts (
    table_name text not null, column_name text not null, misfit_rows integer not null,
    primary key (table_name, column_name));
  create table if not exists misfit_counted_tables (table_name text primary key);
  create table if not exists turns (
    id text primary key, user_id text not null, model text, input_tokens integer, output_tokens integer,
    started_at text not null, ended_at text not null, thread_id text, value_changes text,
    cache_read_tokens integer, cache_write_tokens integer);
  create index if not exists turns_ended on turns (ended_at);
  create table if not exists threads (
    id text primary key, user_id text not null, title text, created_at text not null, updated_at text not null,
    cli_sign_in text, cli_session_id text, cli_instructions_hash text);
  create index if not exists threads_user on threads (user_id, updated_at);
  create table if not exists thread_messages (thread_id text primary key, messages text not null);
  create table if not exists source_runtime (
    source_id text primary key, consecutive_stalls integer not null,
    schedule_paused integer not null, updated_at text not null, synced_connector text, synced_version text);
  create table if not exists response_shapes (
    connector text not null, stream text not null, shape text not null, tested_at text not null,
    primary key (connector, stream));
  create table if not exists browser_partitions (partition text primary key, forget integer not null);
  create table if not exists pending_rechecks (source_id text primary key);
  create table if not exists widget_cache (
    widget_ref text primary key, key text not null, result text not null,
    computed_at text not null, duration_ms integer not null);
  create table if not exists access_tokens (
    id text primary key,
    name text not null,
    role text not null,
    creator_kind text not null,
    creator_id text not null,
    creator_name text not null,
    token_hash blob not null unique,
    hint text not null,
    created_at text not null,
    last_used_at text,
    revoked_at text);
  create index if not exists access_tokens_creator on access_tokens (creator_id, created_at);
  create table if not exists metric_rollups (
    key text primary key,
    model text not null,
    time_column text not null,
    cube_kind text not null,
    table_name text not null,
    model_revision integer not null,
    model_fingerprint text not null,
    timezone text not null,
    spec_hash text not null,
    status text not null,
    skip_reason text,
    dimensions_json text not null,
    metrics_json text not null,
    row_count integer not null,
    built_at text not null);
`

interface AddedColumn {
  table: string
  column: string
  type: string
}

const ADDED_COLUMNS: AddedColumn[] = [
  { table: 'sync_runs', column: 'peak_memory_bytes', type: 'integer' },
  { table: 'sync_runs', column: 'failure', type: 'text' },
  { table: 'threads', column: 'cli_instructions_hash', type: 'text' },
  { table: 'turns', column: 'value_changes', type: 'text' },
  { table: 'turns', column: 'cache_read_tokens', type: 'integer' },
  { table: 'turns', column: 'cache_write_tokens', type: 'integer' },
  { table: 'stream_records', column: 'last_failure', type: 'text' },
  { table: 'stream_records', column: 'skipped_under', type: 'text' },
  { table: 'stream_records', column: 'last_synced_records', type: 'integer' },
]

function addMissingColumns(db: Sqlite): Set<string> {
  const columnsByTable = new Map<string, Set<string>>()
  const added = new Set<string>()
  for (const { table, column, type } of ADDED_COLUMNS) {
    let existing = columnsByTable.get(table)
    if (!existing) {
      existing = new Set(
        db
          .query<{ name: string }, []>(`pragma table_info(${table})`)
          .all()
          .map((row) => row.name),
      )
      columnsByTable.set(table, existing)
    }
    if (existing.has(column)) continue
    db.exec(`alter table ${table} add column ${column} ${type}`)
    existing.add(column)
    added.add(`${table}.${column}`)
  }
  return added
}

export interface SchemaInitResult {
  createdStreamRecords: boolean
  needsSyncedRecordsBackfill: boolean
}

export function initMetaSchema(db: Sqlite): SchemaInitResult {
  const hadStreamRecords =
    db.query(`select 1 from sqlite_master where type = 'table' and name = 'stream_records'`).get() !== null
  db.exec(META_SCHEMA)
  const added = addMissingColumns(db)
  return {
    createdStreamRecords: !hadStreamRecords,
    needsSyncedRecordsBackfill: hadStreamRecords && added.has('stream_records.last_synced_records'),
  }
}
