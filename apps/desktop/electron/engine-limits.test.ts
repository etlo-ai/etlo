import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  engineLimitsState,
  parseEngineLimitsRequest,
  readEngineLimitsPreference,
  resolvedEngineLimitsEnv,
  writeEngineLimitsPreference,
} from './engine-limits'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function tempFile(name: string) {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-limits-'))
  tempDirs.push(dir)
  return join(dir, name)
}

describe('engine limits preference', () => {
  const bounds = engineLimitsState({}, {}, 8, 16 * 1024 ** 3).bounds

  test('accepts valid whole-number overrides and clears nulls', () => {
    expect(parseEngineLimitsRequest({ memoryLimitMiB: 2048, threads: 4, maxSyncs: 3 }, bounds)).toEqual({
      memoryLimitMiB: 2048,
      threads: 4,
      maxSyncs: 3,
    })
    expect(parseEngineLimitsRequest({ memoryLimitMiB: null, threads: null, maxSyncs: null }, bounds)).toEqual(
      {},
    )
  })

  test('refuses out-of-range or non-integer values', () => {
    expect(() => parseEngineLimitsRequest({ memoryLimitMiB: 128 }, bounds)).toThrow('Memory limit')
    expect(() => parseEngineLimitsRequest({ memoryLimitMiB: bounds.maxMemoryMiB + 1 }, bounds)).toThrow(
      'Memory limit',
    )
    expect(() => parseEngineLimitsRequest({ threads: 0 }, bounds)).toThrow('Threads')
    expect(() => parseEngineLimitsRequest({ threads: 2.5 }, bounds)).toThrow('Threads')
    expect(() => parseEngineLimitsRequest({ maxSyncs: 99 }, bounds)).toThrow('Syncs at once')
  })

  test('persists preferences to disk and reads them back', () => {
    const file = tempFile('engine-limits.json')
    expect(readEngineLimitsPreference(file, bounds)).toEqual({})
    writeEngineLimitsPreference(file, { memoryLimitMiB: 1024, threads: 3, maxSyncs: 4 })
    expect(readEngineLimitsPreference(file, bounds)).toEqual({
      memoryLimitMiB: 1024,
      threads: 3,
      maxSyncs: 4,
    })
  })

  test('resolves env with precedence: process.env > saved override > automatic default', () => {
    const withOverride = resolvedEngineLimitsEnv(
      { memoryLimitMiB: 2048, threads: 6, maxSyncs: 5 },
      {},
      8,
      16 * 1024 ** 3,
    )
    expect(withOverride.ETLO_MEMORY_LIMIT).toBe('2048MiB')
    expect(withOverride.ETLO_THREADS).toBe('6')
    expect(withOverride.ETLO_MAX_SYNCS).toBe('5')

    const withEnv = resolvedEngineLimitsEnv(
      { memoryLimitMiB: 2048, threads: 6, maxSyncs: 5 },
      { ETLO_MEMORY_LIMIT: '1GB', ETLO_THREADS: '2', ETLO_MAX_SYNCS: '1' },
      8,
      16 * 1024 ** 3,
    )
    expect(withEnv.ETLO_MEMORY_LIMIT).toBe('1GB')
    expect(withEnv.ETLO_THREADS).toBe('2')
    expect(withEnv.ETLO_MAX_SYNCS).toBe('1')

    const highCore = engineLimitsState({}, {}, 18, 32 * 1024 ** 3)
    expect(highCore.defaults.threads).toBe(4)
    expect(highCore.bounds.maxThreads).toBe(18)
  })
})
