import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearHttpCacheOnce, remotePartitions } from './http-cache'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'http-cache-'))
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('http cache clearing and remote partitions', () => {
  test('clears the cache at the first start and never again', async () => {
    let clears = 0
    const clearing = {
      marker: join(root, 'http-cache-cleared'),
      clear: async () => {
        clears += 1
      },
    }

    expect(await clearHttpCacheOnce(clearing)).toBe('cleared')
    expect(await clearHttpCacheOnce(clearing)).toBe('already-cleared')
    expect(clears).toBe(1)
  })

  test('a clear that fails leaves no marker, so the next start tries again', async () => {
    const marker = join(root, 'http-cache-cleared')
    const failing = clearHttpCacheOnce({
      marker,
      clear: async () => {
        throw new Error('busy')
      },
    })

    await expect(failing).rejects.toThrow('busy')
    expect(existsSync(marker)).toBe(false)
  })

  test('names the partition of every remote engine kept on disk, and no other', () => {
    mkdirSync(join(root, 'Partitions', 'remote-mac-mini.tail1234.ts.net-4323'), { recursive: true })
    mkdirSync(join(root, 'Partitions', 'scraper-shop'), { recursive: true })

    expect(remotePartitions(root)).toEqual(['persist:remote-mac-mini.tail1234.ts.net-4323'])
  })

  test('names no partition where none was ever kept', () => {
    expect(remotePartitions(root)).toEqual([])
  })
})
