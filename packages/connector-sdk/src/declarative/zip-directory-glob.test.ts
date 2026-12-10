import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { open, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { readSelectedEntries } from './zip-directory.ts'

function buildStoredZip(names: string[]): Uint8Array {
  const encoder = new TextEncoder()
  const parts: Uint8Array[] = []
  const central: Uint8Array[] = []
  let offset = 0
  for (const name of names) {
    const nameBytes = encoder.encode(name)
    const data = deflateRawSync(encoder.encode('id,name\n1,ok\n'))
    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(8, 8, true)
    lv.setUint32(18, data.length, true)
    lv.setUint32(22, 13, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    parts.push(local, data)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(20, data.length, true)
    cv.setUint32(24, 13, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    central.push(cd)
    offset += local.length + data.length
  }
  const cdSize = central.reduce((sum, entry) => sum + entry.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, names.length, true)
  ev.setUint16(10, names.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  return Buffer.concat([...parts, ...central, eocd])
}

describe('ZIP entry glob matching', () => {
  test('repeated ** segments avoid exponential backtracking and match nested paths accurately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'etlo-zip-glob-'))
    try {
      const zipPath = join(dir, 'nested.zip')
      const deepPath = `${'a/'.repeat(35)}file.csv`
      await writeFile(zipPath, buildStoredZip([deepPath, 'top/nested/match.csv']))
      const handle = await open(zipPath, 'r')
      try {
        const stat = await handle.stat()
        const hostileGlob = `${'**/'.repeat(12)}nomatch.csv`
        const started = performance.now()
        const missed = await readSelectedEntries(handle, stat.size, {
          entry: hostileGlob,
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
        })
        expect(performance.now() - started).toBeLessThan(50)
        expect(missed).toEqual([])

        const matched = await readSelectedEntries(handle, stat.size, {
          entry: '**/**/nested/**/match.csv',
          maxEntries: 100,
          maxUncompressedBytes: 1024 * 1024,
        })
        expect(matched.map((e) => e.normalizedName)).toEqual(['top/nested/match.csv'])
      } finally {
        await handle.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
