import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'

export interface EngineLimitsPreference {
  memoryLimitMiB?: number
  threads?: number
  maxSyncs?: number
}

export interface EngineLimitsRequest {
  memoryLimitMiB?: number | null
  threads?: number | null
  maxSyncs?: number | null
}

export interface EngineLimitsState {
  overrides: EngineLimitsPreference
  defaults: {
    memoryLimitMiB: number
    threads: number
    maxSyncs: number
  }
  bounds: {
    minMemoryMiB: number
    maxMemoryMiB: number
    minThreads: number
    maxThreads: number
    minMaxSyncs: number
    maxMaxSyncs: number
  }
  envOverrides: {
    memoryLimit: boolean
    threads: boolean
    maxSyncs: boolean
  }
}

const MIN_MEMORY_MIB = 256
const MIN_THREADS = 1
const DEFAULT_MAX_THREADS = 4
const MIN_MAX_SYNCS = 1
const MAX_MAX_SYNCS = 16
const DEFAULT_MAX_SYNCS = 2

function engineLimitsBounds(
  cpus = availableParallelism(),
  totalBytes = totalmem(),
): EngineLimitsState['bounds'] {
  const maxThreads = Math.max(1, cpus)
  const maxMemoryMiB = Math.max(512, Math.floor((totalBytes / 1024 ** 2) * 0.75))
  return {
    minMemoryMiB: MIN_MEMORY_MIB,
    maxMemoryMiB,
    minThreads: MIN_THREADS,
    maxThreads,
    minMaxSyncs: MIN_MAX_SYNCS,
    maxMaxSyncs: MAX_MAX_SYNCS,
  }
}

function defaultEngineLimits(
  cpus = availableParallelism(),
  totalBytes = totalmem(),
): EngineLimitsState['defaults'] {
  return {
    memoryLimitMiB: Math.max(MIN_MEMORY_MIB, Math.min(4096, Math.floor(totalBytes / 1024 ** 2 / 4))),
    threads: Math.min(DEFAULT_MAX_THREADS, Math.max(2, Math.floor(cpus / 2))),
    maxSyncs: DEFAULT_MAX_SYNCS,
  }
}

function clampWhole(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value)) return undefined
  if (value < min || value > max) return undefined
  return value
}

function parseLimitField(
  raw: unknown,
  min: number,
  max: number,
  label: string,
  unit = '',
): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const valid = clampWhole(raw, min, max)
  if (valid !== undefined) return valid
  const suffix = unit ? ` ${unit}` : ''
  throw new Error(`${label} must be a whole number between ${min}${suffix} and ${max}${suffix}.`)
}

export function parseEngineLimitsRequest(
  raw: unknown,
  bounds = engineLimitsBounds(),
): EngineLimitsPreference {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Engine limits must be an object.')
  }
  const input = raw as EngineLimitsRequest
  const next: EngineLimitsPreference = {}
  const memoryLimitMiB = parseLimitField(
    input.memoryLimitMiB,
    bounds.minMemoryMiB,
    bounds.maxMemoryMiB,
    'Memory limit',
    'MiB',
  )
  const threads = parseLimitField(input.threads, bounds.minThreads, bounds.maxThreads, 'Threads')
  const maxSyncs = parseLimitField(input.maxSyncs, bounds.minMaxSyncs, bounds.maxMaxSyncs, 'Syncs at once')
  if (memoryLimitMiB !== undefined) next.memoryLimitMiB = memoryLimitMiB
  if (threads !== undefined) next.threads = threads
  if (maxSyncs !== undefined) next.maxSyncs = maxSyncs
  return next
}

export function readEngineLimitsPreference(
  path: string,
  bounds = engineLimitsBounds(),
): EngineLimitsPreference {
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const raw = parsed as Record<string, unknown>
    const result: EngineLimitsPreference = {}
    const memoryLimitMiB = clampWhole(raw.memoryLimitMiB, bounds.minMemoryMiB, bounds.maxMemoryMiB)
    const threads = clampWhole(raw.threads, bounds.minThreads, bounds.maxThreads)
    const maxSyncs = clampWhole(raw.maxSyncs, bounds.minMaxSyncs, bounds.maxMaxSyncs)
    if (memoryLimitMiB !== undefined) result.memoryLimitMiB = memoryLimitMiB
    if (threads !== undefined) result.threads = threads
    if (maxSyncs !== undefined) result.maxSyncs = maxSyncs
    return result
  } catch {
    return {}
  }
}

export function writeEngineLimitsPreference(path: string, preference: EngineLimitsPreference) {
  const temp = `${path}.tmp`
  writeFileSync(temp, `${JSON.stringify(preference, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

export function engineLimitsState(
  overrides: EngineLimitsPreference,
  env: NodeJS.ProcessEnv = process.env,
  cpus = availableParallelism(),
  totalBytes = totalmem(),
): EngineLimitsState {
  return {
    overrides,
    defaults: defaultEngineLimits(cpus, totalBytes),
    bounds: engineLimitsBounds(cpus, totalBytes),
    envOverrides: {
      memoryLimit: Boolean(env.ETLO_MEMORY_LIMIT),
      threads: Boolean(env.ETLO_THREADS),
      maxSyncs: Boolean(env.ETLO_MAX_SYNCS),
    },
  }
}

export function resolvedEngineLimitsEnv(
  overrides: EngineLimitsPreference,
  env: NodeJS.ProcessEnv = process.env,
  cpus = availableParallelism(),
  totalBytes = totalmem(),
): NodeJS.ProcessEnv {
  const defaults = defaultEngineLimits(cpus, totalBytes)
  const memoryMiB = overrides.memoryLimitMiB ?? defaults.memoryLimitMiB
  const threads = overrides.threads ?? defaults.threads
  const maxSyncs = overrides.maxSyncs ?? defaults.maxSyncs
  return {
    ...env,
    ETLO_THREADS: env.ETLO_THREADS || String(threads),
    ETLO_MEMORY_LIMIT: env.ETLO_MEMORY_LIMIT || `${memoryMiB}MiB`,
    ETLO_MAX_SYNCS: env.ETLO_MAX_SYNCS || String(maxSyncs),
  }
}
