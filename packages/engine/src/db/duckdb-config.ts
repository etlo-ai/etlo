import { availableParallelism } from 'node:os'

// DuckDB: an attach without storage_version leaves an encrypted file in the format it has, so a v1.5.0 file stays one.
export const WAREHOUSE_STORAGE_VERSION = 'v2.0.0'

export interface CompactionThresholds {
  minFreeRatio: number
  minReclaimableBytes: number
  minAbsoluteFreeBytes?: number
}

export interface DuckDBSettings {
  memoryLimit?: string
  warehouses?: number
  tempDirectory?: string
  threads?: number
  queryTimeoutMs?: number
  modelTimeoutMs?: number
  encryptionKey?: string
  checkExtensionSignatures?: boolean
  compaction?: CompactionThresholds
}

export interface ConfigWants {
  externalAccess: boolean
  defaultTempDirectory: string
  encrypted: boolean
}

const MEMORY_UNITS: Record<string, number> = {
  b: 1,
  kb: 1e3,
  mb: 1e6,
  gb: 1e9,
  tb: 1e12,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  tib: 1024 ** 4,
}

const BYTES_PER_THREAD = 128 * 1024 ** 2
const DEFAULT_MAX_THREADS = 4

export function parseMemoryLimitBytes(limit: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]*)\s*$/.exec(limit)
  if (!match) return undefined
  const unit = MEMORY_UNITS[(match[2] ?? '').toLowerCase() || 'b']
  if (unit === undefined) return undefined
  return Number(match[1]) * unit
}

export function divideMemoryLimit(limit: string, by: number) {
  if (by <= 1) return limit
  const bytes = parseMemoryLimitBytes(limit)
  if (bytes === undefined) return limit
  const kib = Math.floor(bytes / by / 1024)
  return `${kib}KiB`
}

export function threadsForMemoryLimit(limit: string, cpus = availableParallelism()): number | undefined {
  const bytes = parseMemoryLimitBytes(limit)
  if (bytes === undefined) return undefined
  const capped = Math.max(1, Math.floor(bytes / BYTES_PER_THREAD))
  return capped < cpus ? capped : undefined
}

function memoryLimitBytesOf(settings: DuckDBSettings, env: NodeJS.ProcessEnv = process.env) {
  const limit = memoryLimitOf(settings, env)
  return limit === undefined ? undefined : parseMemoryLimitBytes(limit)
}

const DEFAULT_MAX_RESULT_BYTES = 16 * 1024 * 1024
const MIN_MAX_RESULT_BYTES = 1 * 1024 * 1024
const MAX_EXPANSION_BYTES = 1 * 1024 * 1024
const MAX_BITSTRING_BITS = MAX_EXPANSION_BYTES * 8
const MAX_BAR_WIDTH = 10_000

export function maxResultBytesOf(settings: DuckDBSettings, env: NodeJS.ProcessEnv = process.env) {
  const memBytes = memoryLimitBytesOf(settings, env)
  if (memBytes === undefined) return DEFAULT_MAX_RESULT_BYTES
  return Math.min(DEFAULT_MAX_RESULT_BYTES, Math.max(MIN_MAX_RESULT_BYTES, Math.floor(memBytes / 4)))
}

export function warehouseBootstrapSql(syncSchema: string, stageSchema: string, rollupSchema = '_rollup') {
  return `
    create schema if not exists ${syncSchema};
    create schema if not exists ${stageSchema};
    create schema if not exists ${rollupSchema};
    create schema if not exists models;
    create table if not exists ${syncSchema}.stream_state (
      source_id varchar, stream varchar, state json, updated_at timestamp,
      primary key (source_id, stream));
    create table if not exists ${syncSchema}.stream_mode (
      source_id varchar, stream varchar, mode varchar,
      primary key (source_id, stream));
    create table if not exists ${syncSchema}.stream_key (
      source_id varchar, stream varchar, key json,
      primary key (source_id, stream));
    create table if not exists ${syncSchema}.stream_snapshot (
      source_id varchar, stream varchar, completed_at timestamp,
      primary key (source_id, stream));
    create table if not exists ${syncSchema}.stream_resync (
      source_id varchar, stream varchar, asked_at timestamp,
      primary key (source_id, stream));
    create table if not exists ${syncSchema}.source_state (
      source_id varchar primary key, state json, updated_at timestamp);
    create table if not exists ${syncSchema}.stream_names (
      source_id varchar, stream varchar, source varchar, column_sources json,
      primary key (source_id, stream));
  `
}

export const BOUNDED_EXPANSION_MACROS_SQL = `
  create temp macro repeat(s, n) as
    case
      when s is null or n is null then null
      when n <= 0 then system.main.repeat(s, 0)
      when (strlen(s::varchar)::hugeint * n::hugeint) > ${MAX_EXPANSION_BYTES} then error('repeat() exceeds the 1 MiB output limit')
      else system.main.repeat(s, least(n::bigint, (${MAX_EXPANSION_BYTES} // greatest(strlen(s::varchar)::bigint, 1))))
    end;
  create temp macro lpad(s, n, pad) as
    case
      when s is null or n is null or pad is null then null
      when n::hugeint * greatest(strlen(pad::varchar)::hugeint, 1::hugeint) > ${MAX_EXPANSION_BYTES} then error('lpad() exceeds the 1 MiB output limit')
      else system.main.lpad(s, least(n::integer, (${MAX_EXPANSION_BYTES} // greatest(strlen(pad::varchar)::integer, 1))), pad)
    end;
  create temp macro rpad(s, n, pad) as
    case
      when s is null or n is null or pad is null then null
      when n::hugeint * greatest(strlen(pad::varchar)::hugeint, 1::hugeint) > ${MAX_EXPANSION_BYTES} then error('rpad() exceeds the 1 MiB output limit')
      else system.main.rpad(s, least(n::integer, (${MAX_EXPANSION_BYTES} // greatest(strlen(pad::varchar)::integer, 1))), pad)
    end;
  create temp macro bitstring(s, n) as
    case
      when s is null or n is null then null
      when n::hugeint > ${MAX_BITSTRING_BITS} then error('bitstring() exceeds the 1 MiB output limit')
      else system.main.bitstring(s, least(n::integer, ${MAX_BITSTRING_BITS}))
    end;
  create temp macro bar(x, mn, mx, w := 80.0) as
    case
      when w > ${MAX_BAR_WIDTH} then error('bar() exceeds the 10000 character width limit')
      else system.main.bar(x, mn, mx, least(w::double, ${MAX_BAR_WIDTH}.0))
    end;
`

function memoryLimitOf(settings: DuckDBSettings, env: NodeJS.ProcessEnv) {
  if (settings.memoryLimit) return settings.memoryLimit
  const budget = env.ETLO_MEMORY_LIMIT
  if (budget === undefined) return undefined
  return divideMemoryLimit(budget, settings.warehouses ?? 1)
}

function threadsOf(
  settings: DuckDBSettings,
  env: NodeJS.ProcessEnv,
  memoryLimit: string | undefined,
  cpus: number,
) {
  if (settings.threads !== undefined) return settings.threads
  if (env.ETLO_THREADS) return Number(env.ETLO_THREADS)
  if (memoryLimit !== undefined) return threadsForMemoryLimit(memoryLimit, cpus)
  return cpus > DEFAULT_MAX_THREADS ? DEFAULT_MAX_THREADS : undefined
}

export function duckdbConfig(settings: DuckDBSettings, wants: ConfigWants, cpus = availableParallelism()) {
  const env = process.env
  const config: Record<string, string> = {
    temp_directory: settings.tempDirectory ?? env.ETLO_TEMP_DIRECTORY ?? wants.defaultTempDirectory,
    autoinstall_known_extensions: 'false',
    autoload_known_extensions: 'false',
    async_threads: '2',
    allocator_background_threads: 'true',
    allocator_flush_threshold: '16MiB',
    allocator_bulk_deallocation_flush_threshold: '64MiB',
  }
  const memoryLimit = memoryLimitOf(settings, env)
  const threads = threadsOf(settings, env, memoryLimit, cpus)
  if (memoryLimit) config.memory_limit = memoryLimit
  if (threads) config.threads = String(threads)
  config.checkpoint_threshold = '128MB'
  if (wants.encrypted) config.temp_file_encryption = 'true'
  if (!wants.externalAccess) config.enable_external_access = 'false'
  if (settings.checkExtensionSignatures === false) config.allow_unsigned_extensions = 'true'
  return config
}
