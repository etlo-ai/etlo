import { availableParallelism } from 'node:os'

// DuckDB: an attach without storage_version leaves an encrypted file in the format it has, so a v1.5.0 file stays one.
export const WAREHOUSE_STORAGE_VERSION = 'v2.0.0'

export interface CompactionThresholds {
  minFreeRatio: number
  minReclaimableBytes: number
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
