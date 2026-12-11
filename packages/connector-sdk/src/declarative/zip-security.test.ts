import { describe, expect, test } from 'bun:test'
import { formatByteLimit } from './zip-directory.ts'
import { ByteBudget, zipEntries, type Bytes } from './zip-reader.ts'

interface SimpleZipEntry {
  name: string
  data: string
  method?: 'stored' | 'deflate'
}

function buildSimpleZip(entries: readonly SimpleZipEntry[]): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  const encoder = new TextEncoder()

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = encoder.encode(entry.data)
    const method = entry.method === 'stored' ? 0 : 8
    const compressed = method === 0 ? raw : Bun.deflateSync(raw)
    const crc = Bun.hash.crc32(raw)

    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, compressed.length, true)
    lv.setUint32(22, raw.length, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh, compressed)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, compressed.length, true)
    cv.setUint32(24, raw.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)
    centralParts.push(cdh)
    offset += lfh.length + compressed.length
  }

  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)

  const parts = [...localParts, ...centralParts, eocd]
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of parts) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

function streamOfChunks(chunks: readonly Uint8Array[]): ReadableStream<Bytes> {
  return new ReadableStream<Bytes>({
    start(controller) {
      for (const chunk of chunks) {
        const copy = new Uint8Array(new ArrayBuffer(chunk.length))
        copy.set(chunk)
        controller.enqueue(copy)
      }
      controller.close()
    },
  })
}

async function drainZipEntries(
  chunks: readonly Uint8Array[],
  limits: { maxCompressedBytes: number; maxUncompressedBytes: number; maxEntries: number },
  signal = new AbortController().signal,
): Promise<void> {
  for await (const entry of zipEntries(streamOfChunks(chunks), { limits, signal })) {
    const reader = entry.stream.getReader()
    while (true) {
      const next = await reader.read()
      if (next.done) break
    }
  }
}

describe('ZIP archive security limits and unsafe entry paths', () => {
  test('formats byte limits in GB, MB, and exact bytes', () => {
    expect(formatByteLimit(1024 ** 3)).toBe('1 GB')
    expect(formatByteLimit(1024 ** 3 + 512)).toBe(`${(1024 ** 3 + 512).toLocaleString('en')} bytes`)
    expect(formatByteLimit(2 * 1024 ** 2)).toBe('2 MB')
    expect(formatByteLimit(512)).toBe('512 bytes')
  })

  test('refuses absolute Unix, Windows backslash, drive-letter, and null-byte entry paths', async () => {
    const generous = { maxCompressedBytes: 1024 * 1024, maxUncompressedBytes: 1024 * 1024, maxEntries: 10 }
    for (const badPath of ['/etc/passwd', '\\escape.jsonl', 'C:/escape.jsonl']) {
      const zip = buildSimpleZip([{ name: badPath, data: '{"id":1}\n' }])
      await expect(drainZipEntries([zip], generous)).rejects.toThrow('absolute path')
    }
    const nullZip = buildSimpleZip([{ name: 'bad\0.jsonl', data: '{"id":1}\n' }])
    await expect(drainZipEntries([nullZip], generous)).rejects.toThrow('null byte')
  })

  test('enforces compressed, declared uncompressed, entry count, inflated byte limits, and pre-aborted signals', async () => {
    const payload = 'a'.repeat(400)
    const zip = buildSimpleZip([{ name: 'data.jsonl', data: payload, method: 'deflate' }])
    const half = Math.ceil(zip.length / 2)
    await expect(
      drainZipEntries([zip.slice(0, half), zip.slice(half)], {
        maxCompressedBytes: zip.length - 1,
        maxUncompressedBytes: 1024 * 1024,
        maxEntries: 10,
      }),
    ).rejects.toThrow('compressed size limit')

    await expect(
      drainZipEntries([zip], {
        maxCompressedBytes: 1024 * 1024,
        maxUncompressedBytes: payload.length - 1,
        maxEntries: 10,
      }),
    ).rejects.toThrow('uncompressed data exceeds')

    const three = buildSimpleZip([
      { name: 'a.jsonl', data: '{"id":1}\n' },
      { name: 'b.jsonl', data: '{"id":2}\n' },
      { name: 'c.jsonl', data: '{"id":3}\n' },
    ])
    await expect(
      drainZipEntries([three], {
        maxCompressedBytes: 1024 * 1024,
        maxUncompressedBytes: 1024 * 1024,
        maxEntries: 2,
      }),
    ).rejects.toThrow('2-entry limit')

    const spoofed = buildSimpleZip([{ name: 'bomb.jsonl', data: 'x'.repeat(2_000), method: 'deflate' }])
    const cdSig = spoofed.findIndex(
      (_, i) =>
        spoofed[i] === 0x50 && spoofed[i + 1] === 0x4b && spoofed[i + 2] === 0x01 && spoofed[i + 3] === 0x02,
    )
    new DataView(spoofed.buffer, spoofed.byteOffset).setUint32(cdSig + 24, 10, true)
    await expect(
      drainZipEntries([spoofed], {
        maxCompressedBytes: 1024 * 1024,
        maxUncompressedBytes: 100,
        maxEntries: 10,
      }),
    ).rejects.toThrow('uncompressed data exceeds')

    const budget = new ByteBudget(10, 'test')
    budget.consume(10)
    expect(() => budget.consume(1)).toThrow('exceeds')

    const abortedSignal = AbortSignal.abort(new Error('already aborted'))
    await expect(
      drainZipEntries(
        [zip],
        { maxCompressedBytes: 1024 * 1024, maxUncompressedBytes: 1024 * 1024, maxEntries: 10 },
        abortedSignal,
      ),
    ).rejects.toThrow('already aborted')
  })
})
