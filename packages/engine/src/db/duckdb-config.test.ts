import { afterEach, describe, expect, test } from 'bun:test'
import {
  divideMemoryLimit,
  duckdbConfig,
  parseMemoryLimitBytes,
  threadsForMemoryLimit,
} from './duckdb-config.ts'

const savedMemory = process.env.ETLO_MEMORY_LIMIT
const savedThreads = process.env.ETLO_THREADS

afterEach(() => {
  if (savedMemory === undefined) delete process.env.ETLO_MEMORY_LIMIT
  else process.env.ETLO_MEMORY_LIMIT = savedMemory
  if (savedThreads === undefined) delete process.env.ETLO_THREADS
  else process.env.ETLO_THREADS = savedThreads
})

const WANTS = { externalAccess: false, defaultTempDirectory: '/tmp/wh.tmp', encrypted: false }

describe('parseMemoryLimitBytes', () => {
  test('parses decimal and binary units including DuckDB formatting', () => {
    expect(parseMemoryLimitBytes('256MB')).toBe(256_000_000)
    expect(parseMemoryLimitBytes('256.0 MiB')).toBe(256 * 1024 ** 2)
    expect(parseMemoryLimitBytes('1.5 GiB')).toBe(1.5 * 1024 ** 3)
    expect(parseMemoryLimitBytes('not-a-size')).toBeUndefined()
  })
})

describe('threadsForMemoryLimit', () => {
  test('scales threads to roughly 128 MiB per thread when below CPU count', () => {
    expect(threadsForMemoryLimit('64MiB', 18)).toBe(1)
    expect(threadsForMemoryLimit('256MiB', 18)).toBe(2)
    expect(threadsForMemoryLimit('512MiB', 18)).toBe(4)
    expect(threadsForMemoryLimit('1GiB', 18)).toBe(8)
    expect(threadsForMemoryLimit('2GiB', 18)).toBe(16)
  })

  test('leaves DuckDB default threads alone when memory is generous', () => {
    expect(threadsForMemoryLimit('4GiB', 18)).toBeUndefined()
    expect(threadsForMemoryLimit('512MiB', 4)).toBeUndefined()
  })
})

describe('duckdbConfig thread scaling', () => {
  test('caps threads from memoryLimit when no explicit threads are set', () => {
    delete process.env.ETLO_MEMORY_LIMIT
    delete process.env.ETLO_THREADS
    expect(duckdbConfig({ memoryLimit: '512MiB' }, WANTS, 18).threads).toBe('4')
    expect(duckdbConfig({ memoryLimit: '4GiB' }, WANTS, 18).threads).toBeUndefined()
  })

  test('scales threads against each warehouse share when ETLO_MEMORY_LIMIT is split', () => {
    process.env.ETLO_MEMORY_LIMIT = '2GiB'
    delete process.env.ETLO_THREADS
    const config = duckdbConfig({ warehouses: 4 }, WANTS, 18)
    expect(config.memory_limit).toBe(divideMemoryLimit('2GiB', 4))
    expect(config.threads).toBe('4')
  })

  test('preserves explicit threads setting and ETLO_THREADS over memory scaling', () => {
    process.env.ETLO_MEMORY_LIMIT = '256MiB'
    delete process.env.ETLO_THREADS
    expect(duckdbConfig({ threads: 6 }, WANTS, 18).threads).toBe('6')

    process.env.ETLO_THREADS = '5'
    expect(duckdbConfig({}, WANTS, 18).threads).toBe('5')
  })

  test('caps default threads to 4 on high-core hosts when memoryLimit and ETLO_THREADS are unset', () => {
    delete process.env.ETLO_MEMORY_LIMIT
    delete process.env.ETLO_THREADS
    expect(duckdbConfig({}, WANTS, 18).threads).toBe('4')
    expect(duckdbConfig({}, WANTS, 4).threads).toBeUndefined()
  })

  test('bounds async I/O threads and configures prompt allocator flushing', () => {
    const config = duckdbConfig({}, WANTS, 18)
    expect(config.async_threads).toBe('2')
    expect(config.allocator_background_threads).toBe('true')
    expect(config.allocator_flush_threshold).toBe('16MiB')
    expect(config.allocator_bulk_deallocation_flush_threshold).toBe('64MiB')
  })
})
