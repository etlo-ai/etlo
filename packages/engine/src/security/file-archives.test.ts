import type { ArchiveLimits } from '@etlo/connector-sdk'
import { connectorFromSpec, parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import { afterEach, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  openTestEngine,
  owner,
  testStreamSync,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

interface ZipEntryFixture {
  name: string
  data: Uint8Array | string
  method?: 'stored' | 'deflate'
  zip64?: boolean
  overrideUncompressedSize?: number | bigint
}

function buildZip(entries: ZipEntryFixture[], options: { forceZip64Eocd?: boolean } = {}): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  const encoder = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method === 'stored' ? 0 : 8
    const compressed = method === 0 ? raw : new Uint8Array(deflateRawSync(raw))
    const crc = crc32(raw)
    const uncompSize = BigInt(entry.overrideUncompressedSize ?? raw.length)
    const compSize = BigInt(compressed.length)
    const useZip64 =
      Boolean(entry.zip64) ||
      uncompSize >= 0xffffffffn ||
      compSize >= 0xffffffffn ||
      BigInt(offset) >= 0xffffffffn

    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, useZip64 ? 45 : 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, useZip64 ? 0xffffffff : Number(compSize), true)
    lv.setUint32(22, useZip64 ? 0xffffffff : Number(uncompSize), true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh, compressed)

    const extra = useZip64 ? zip64Extra(uncompSize, compSize, BigInt(offset)) : new Uint8Array(0)
    const cdh = new Uint8Array(46 + nameBytes.length + extra.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, useZip64 ? 45 : 20, true)
    cv.setUint16(6, useZip64 ? 45 : 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, useZip64 ? 0xffffffff : Number(compSize), true)
    cv.setUint32(24, useZip64 ? 0xffffffff : Number(uncompSize), true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint16(30, extra.length, true)
    cv.setUint32(42, useZip64 ? 0xffffffff : offset, true)
    cdh.set(nameBytes, 46)
    cdh.set(extra, 46 + nameBytes.length)
    centralParts.push(cdh)

    offset += lfh.length + compressed.length
  }

  const cdOffset = offset
  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const useZip64Eocd =
    Boolean(options.forceZip64Eocd) ||
    entries.length >= 0xffff ||
    cdSize >= 0xffffffff ||
    cdOffset >= 0xffffffff

  const tailParts: Uint8Array[] = []
  if (useZip64Eocd) {
    const z64Eocd = new Uint8Array(56)
    const zv = new DataView(z64Eocd.buffer)
    zv.setUint32(0, 0x06064b50, true)
    zv.setBigUint64(4, 44n, true)
    zv.setUint16(12, 45, true)
    zv.setUint16(14, 45, true)
    zv.setBigUint64(24, BigInt(entries.length), true)
    zv.setBigUint64(32, BigInt(entries.length), true)
    zv.setBigUint64(40, BigInt(cdSize), true)
    zv.setBigUint64(48, BigInt(cdOffset), true)
    const z64Loc = new Uint8Array(20)
    const lv = new DataView(z64Loc.buffer)
    lv.setUint32(0, 0x07064b50, true)
    lv.setBigUint64(8, BigInt(cdOffset + cdSize), true)
    lv.setUint32(16, 1, true)
    tailParts.push(z64Eocd, z64Loc)
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, useZip64Eocd ? 0xffff : entries.length, true)
  ev.setUint16(10, useZip64Eocd ? 0xffff : entries.length, true)
  ev.setUint32(12, useZip64Eocd ? 0xffffffff : cdSize, true)
  ev.setUint32(16, useZip64Eocd ? 0xffffffff : cdOffset, true)
  tailParts.push(eocd)

  const all = [...localParts, ...centralParts, ...tailParts]
  const total = all.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const part of all) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

function zip64Extra(uncomp: bigint, comp: bigint, localOffset: bigint): Uint8Array {
  const buf = new Uint8Array(28)
  const view = new DataView(buf.buffer)
  view.setUint16(0, 0x0001, true)
  view.setUint16(2, 24, true)
  view.setBigUint64(4, uncomp, true)
  view.setBigUint64(12, comp, true)
  view.setBigUint64(20, localOffset, true)
  return buf
}

async function zipTempFiles(): Promise<string[]> {
  const names = await readdir(tmpdir())
  return names.filter((name) => name.startsWith('etlo-zip-') && name.endsWith('.zip'))
}

async function expectNoLeakedTempFiles(run: () => Promise<void>) {
  const before = new Set(await zipTempFiles())
  await run()
  const leaked = (await zipTempFiles()).filter((name) => !before.has(name))
  expect(leaked).toEqual([])
}

function archiveSpec(port: number | undefined) {
  return {
    id: 'archive_sec',
    name: 'Archive Security',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${port}`,
    streams: [
      {
        name: 'item',
        path: '/archive.zip',
        file: { format: 'jsonl' as const },
        primaryKey: ['id'],
        schema: {
          type: 'object' as const,
          properties: { id: { type: 'integer' as const } },
        },
      },
    ],
  }
}

async function syncArchiveWithDefaults(zip: Uint8Array) {
  const server = localServer(() => new Response(zip))
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const workspace = workspaceOf(engine)
  await workspace.saveConnectorSpec('archive_sec', archiveSpec(server.port))
  await workspace.saveSource({
    id: 'archive_sec',
    name: 'Archive Security',
    connector: 'archive_sec',
    config: {},
  })
  return engine.sync(owner, 'archive_sec')
}

async function syncArchiveWithLimits(
  respond: (request: Request) => Response | Promise<Response>,
  archiveLimits: ArchiveLimits,
) {
  const server = localServer(respond)
  const engine = await openTestEngine()
  const parsed = parseConnectorSpec(archiveSpec(server.port))
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  const connector = connectorFromSpec(parsed.spec)
  const ctx = { ...connectorContext(), archiveLimits }
  const [stream] = await connector.discover(ctx, { landed: [] })
  const sync = testStreamSync(engine, { stream: stream!, mode: 'merge' }, { connector, ctx })
  return { sync, engine }
}

describe('ZIP archive path traversal refusal', () => {
  test.each([
    ['../escape.jsonl', 'path traversal'],
    ['reports/../../escape.jsonl', 'path traversal'],
    ['..\\escape.jsonl', 'path traversal'],
    ['/etc/passwd', 'absolute path'],
    ['C:\\Windows\\win.ini', 'absolute path'],
  ])(
    'refuses archive entry "%s" during engine sync and cleans up the spooled temp file',
    async (entryName, expected) => {
      const zip = buildZip([
        { name: 'ok.jsonl', data: '{"id":1}\n' },
        { name: entryName, data: '{"id":2}\n' },
      ])
      await expectNoLeakedTempFiles(async () => {
        const outcome = await syncArchiveWithDefaults(zip)
        expect(outcome.status).toBe('failed')
        expect(outcome.error).toContain(expected)
      })
    },
  )
})

describe('ZIP archive entry count and size caps', () => {
  test('refuses an archive with more than 10,000 entries under default production limits', async () => {
    const entries: ZipEntryFixture[] = Array.from({ length: 10_001 }, (_, i) => ({
      name: `f${i}.jsonl`,
      data: '',
      method: 'stored',
    }))
    const zip = buildZip(entries)
    await expectNoLeakedTempFiles(async () => {
      const outcome = await syncArchiveWithDefaults(zip)
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toContain('10,000-entry limit')
    })
  })

  test('refuses a ZIP64 archive declaring over 10 GB uncompressed under default production limits', async () => {
    const elevenGb = 11n * 1024n * 1024n * 1024n
    const zip = buildZip(
      [{ name: 'huge.jsonl', data: '{"id":1}\n', zip64: true, overrideUncompressedSize: elevenGb }],
      { forceZip64Eocd: true },
    )
    await expectNoLeakedTempFiles(async () => {
      const outcome = await syncArchiveWithDefaults(zip)
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toContain('10 GB limit')
    })
  })

  test('stops a streaming ZIP bomb with a lying Central Directory header at the uncompressed cap', async () => {
    const fourMbZeros = new Uint8Array(4 * 1024 * 1024)
    const bombZip = buildZip([
      {
        name: 'bomb.jsonl',
        data: fourMbZeros,
        method: 'deflate',
        overrideUncompressedSize: 16,
      },
    ])
    const limits: ArchiveLimits = {
      maxCompressedBytes: 10 * 1024 * 1024,
      maxUncompressedBytes: 64 * 1024,
      maxEntries: 10_000,
    }
    await expectNoLeakedTempFiles(async () => {
      const { sync, engine } = await syncArchiveWithLimits(() => new Response(bombZip), limits)
      await expect(sync.sync()).rejects.toThrow('ZIP archive uncompressed data exceeds')
      const rows = await duckdbOf(engine).rows<{ n: number }>('select count(*)::int as n from test.item')
      expect(rows).toEqual([{ n: 0 }])
    })
  })

  test('enforces total uncompressed cap across multiple entries and nested gzip-inside-ZIP bombs', async () => {
    const chunk = '{"id":1}\n'.repeat(4_500)
    const multiEntry = buildZip([
      { name: 'part1.jsonl', data: chunk, method: 'deflate', overrideUncompressedSize: 16 },
      { name: 'part2.jsonl', data: chunk, method: 'deflate', overrideUncompressedSize: 16 },
    ])
    const limits: ArchiveLimits = {
      maxCompressedBytes: 10 * 1024 * 1024,
      maxUncompressedBytes: 64 * 1024,
      maxEntries: 10_000,
    }
    await expectNoLeakedTempFiles(async () => {
      const { sync } = await syncArchiveWithLimits(() => new Response(multiEntry), limits)
      await expect(sync.sync()).rejects.toThrow('ZIP archive uncompressed data exceeds')
    })

    const gzippedBomb = Bun.gzipSync(new Uint8Array(512 * 1024))
    const nestedBomb = buildZip([{ name: 'nested.jsonl.gz', data: gzippedBomb, method: 'stored' }])
    await expectNoLeakedTempFiles(async () => {
      const { sync } = await syncArchiveWithLimits(() => new Response(nestedBomb), limits)
      await expect(sync.sync()).rejects.toThrow('ZIP archive uncompressed data exceeds')
    })
  })

  test('aborts spooling and deletes temp file when compressed archive exceeds the compressed size cap', async () => {
    let serverAborted = () => {}
    const aborted = new Promise<void>((resolve) => (serverAborted = resolve))
    const oversizedStream = (request: Request) => {
      request.signal.addEventListener('abort', serverAborted)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            const chunk = new Uint8Array(32 * 1024)
            chunk.set([0x50, 0x4b, 0x03, 0x04], 0)
            controller.enqueue(chunk)
            controller.enqueue(new Uint8Array(32 * 1024))
            controller.enqueue(new Uint8Array(32 * 1024))
          },
        }),
      )
    }
    const limits: ArchiveLimits = {
      maxCompressedBytes: 64 * 1024,
      maxUncompressedBytes: 10 * 1024 * 1024,
      maxEntries: 10_000,
    }
    await expectNoLeakedTempFiles(async () => {
      const { sync } = await syncArchiveWithLimits(oversizedStream, limits)
      await expect(sync.sync()).rejects.toThrow('compressed size limit')
      await aborted
    })
  })

  test('stops a standalone gzip bomb of short lines at the uncompressed cap', async () => {
    const bomb = Bun.gzipSync(new TextEncoder().encode('\n'.repeat(512 * 1024)))
    expect(bomb.length).toBeLessThan(8 * 1024)
    const limits: ArchiveLimits = {
      maxCompressedBytes: 10 * 1024 * 1024,
      maxUncompressedBytes: 64 * 1024,
      maxEntries: 10_000,
    }
    const { sync, engine } = await syncArchiveWithLimits(() => new Response(bomb), limits)
    await expect(sync.sync()).rejects.toThrow('gzip file uncompressed data exceeds')
    const rows = await duckdbOf(engine).rows<{ n: number }>('select count(*)::int as n from test.item')
    expect(rows).toEqual([{ n: 0 }])
  })
})
