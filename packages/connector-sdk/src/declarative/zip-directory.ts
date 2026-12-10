import type { FileHandle } from 'node:fs/promises'
import { FileFormatError } from './csv-reader.ts'

const CDH_SIGNATURE = 0x02014b50
const EOCD_SIGNATURE = 0x06054b50
const ZIP64_EOCD_SIGNATURE = 0x06064b50
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50
const ZIP64_EXTRA_ID = 0x0001
const SENTINEL_16 = 0xffff
const SENTINEL_32 = 0xffffffff
const MAX_EOCD_SEARCH = 22 + 65_535
const CD_BUFFER_BYTES = 64 * 1024

interface DirectoryLocation {
  entryCount: number
  cdOffset: number
  cdSize: number
}

export interface ZipEntry {
  name: string
  normalizedName: string
  flags: number
  method: number
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

export function formatByteLimit(bytes: number): string {
  const gb = 1024 * 1024 * 1024
  if (bytes >= gb && bytes % gb === 0) return `${bytes / gb} GB`
  const mb = 1024 * 1024
  if (bytes >= mb && bytes % mb === 0) return `${bytes / mb} MB`
  return `${bytes.toLocaleString('en')} bytes`
}

export async function readExact(handle: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const result = await handle.read(buffer, total, length - total, position + total)
    if (result.bytesRead === 0) {
      throw new FileFormatError('ZIP archive is truncated or corrupt (unexpected end of archive)')
    }
    total += result.bytesRead
  }
  return buffer
}

export async function readSelectedEntries(
  handle: FileHandle,
  fileSize: number,
  options: { entry?: string; maxEntries: number; maxUncompressedBytes: number },
): Promise<ZipEntry[]> {
  const dir = await locateDirectory(handle, fileSize, options.maxEntries)
  const allEntries = await parseCentralDirectory(handle, dir, options.maxEntries)
  return selectEntries(allEntries, options.entry, options.maxUncompressedBytes)
}

async function findEocd(handle: FileHandle, fileSize: number) {
  if (fileSize < 22) {
    throw new FileFormatError('ZIP archive is truncated or corrupt (missing End of Central Directory)')
  }
  const tailSize = Math.min(fileSize, MAX_EOCD_SEARCH)
  const tailStart = fileSize - tailSize
  const tail = await readExact(handle, tailStart, tailSize)
  for (let i = tailSize - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== EOCD_SIGNATURE) continue
    if (i + 22 + tail.readUInt16LE(i + 20) !== tailSize) continue
    return { offset: tailStart + i, record: tail.subarray(i, i + 22) }
  }
  throw new FileFormatError('ZIP archive is truncated or corrupt (missing End of Central Directory)')
}

function safeUint64(value: bigint, label: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new FileFormatError(`ZIP archive ${label} exceeds supported range`)
  }
  return Number(value)
}

async function readZip64Directory(handle: FileHandle, fileSize: number, eocdOffset: number) {
  if (eocdOffset < 20) {
    throw new FileFormatError('ZIP archive is truncated or corrupt (missing ZIP64 locator)')
  }
  const locator = await readExact(handle, eocdOffset - 20, 20)
  if (locator.readUInt32LE(0) !== ZIP64_LOCATOR_SIGNATURE) {
    throw new FileFormatError('ZIP archive is truncated or corrupt (invalid ZIP64 locator)')
  }
  const z64Offset = safeUint64(locator.readBigUInt64LE(8), 'ZIP64 header offset')
  if (z64Offset + 56 > fileSize) {
    throw new FileFormatError('ZIP archive is truncated or corrupt (ZIP64 header extends past end of file)')
  }
  const z64 = await readExact(handle, z64Offset, 56)
  if (z64.readUInt32LE(0) !== ZIP64_EOCD_SIGNATURE) {
    throw new FileFormatError('ZIP archive is truncated or corrupt (invalid ZIP64 End of Central Directory)')
  }
  return {
    disk: z64.readUInt32LE(16),
    cdDisk: z64.readUInt32LE(20),
    entryCount: safeUint64(z64.readBigUInt64LE(32), 'entry count'),
    cdSize: safeUint64(z64.readBigUInt64LE(40), 'Central Directory size'),
    cdOffset: safeUint64(z64.readBigUInt64LE(48), 'Central Directory offset'),
  }
}

async function locateDirectory(
  handle: FileHandle,
  fileSize: number,
  maxEntries: number,
): Promise<DirectoryLocation> {
  const { offset: eocdOffset, record } = await findEocd(handle, fileSize)
  let disk = record.readUInt16LE(4)
  let cdDisk = record.readUInt16LE(6)
  let entryCount = record.readUInt16LE(10)
  let cdSize = record.readUInt32LE(12)
  let cdOffset = record.readUInt32LE(16)
  const needsZip64 =
    disk === SENTINEL_16 ||
    cdDisk === SENTINEL_16 ||
    entryCount === SENTINEL_16 ||
    cdSize === SENTINEL_32 ||
    cdOffset === SENTINEL_32
  if (needsZip64) {
    ;({ disk, cdDisk, entryCount, cdSize, cdOffset } = await readZip64Directory(handle, fileSize, eocdOffset))
  }
  if (disk !== 0 || cdDisk !== 0) {
    throw new FileFormatError('multi-disk ZIP archives are not supported')
  }
  if (entryCount > maxEntries) {
    throw new FileFormatError(
      `ZIP archive contains ${entryCount.toLocaleString('en')} entries, exceeding the ${maxEntries.toLocaleString('en')}-entry limit`,
    )
  }
  if (cdOffset + cdSize > fileSize) {
    throw new FileFormatError(
      'ZIP archive is truncated or corrupt (Central Directory extends past end of file)',
    )
  }
  return { entryCount, cdOffset, cdSize }
}

class BufferedFileReader {
  private position: number
  private buffer: Buffer = Buffer.alloc(0)
  private bufferStart = 0

  constructor(
    private readonly handle: FileHandle,
    start: number,
    private readonly end: number,
  ) {
    this.position = start
  }

  get remaining(): number {
    return this.end - this.position
  }

  async read(length: number): Promise<Buffer> {
    if (length > this.remaining) {
      throw new FileFormatError('ZIP archive is truncated or corrupt (Central Directory entry truncated)')
    }
    const localOffset = this.position - this.bufferStart
    if (localOffset >= 0 && localOffset + length <= this.buffer.length) {
      this.position += length
      return this.buffer.subarray(localOffset, localOffset + length)
    }
    if (length >= CD_BUFFER_BYTES) {
      const direct = await readExact(this.handle, this.position, length)
      this.position += length
      return direct
    }
    const toFetch = Math.min(CD_BUFFER_BYTES, this.remaining)
    this.bufferStart = this.position
    this.buffer = await readExact(this.handle, this.position, toFetch)
    this.position += length
    return this.buffer.subarray(0, length)
  }

  skip(length: number) {
    if (length > this.remaining) {
      throw new FileFormatError('ZIP archive is truncated or corrupt (Central Directory entry truncated)')
    }
    this.position += length
  }
}

function parseZip64Extra(
  extra: Buffer,
  sizes: { uncomp: number; comp: number; localOffset: number; diskStart: number },
) {
  let pos = 0
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos)
    const dataSize = extra.readUInt16LE(pos + 2)
    const bodyStart = pos + 4
    pos = bodyStart + dataSize
    if (headerId !== ZIP64_EXTRA_ID || pos > extra.length) continue
    return readZip64Fields(extra.subarray(bodyStart, pos), sizes)
  }
  throw new FileFormatError('ZIP archive is corrupt (missing ZIP64 extra field for entry)')
}

function readZip64Fields(
  field: Buffer,
  sizes: { uncomp: number; comp: number; localOffset: number; diskStart: number },
) {
  let at = 0
  const next64 = (label: string) => {
    if (at + 8 > field.length) {
      throw new FileFormatError(`ZIP archive is corrupt (truncated ZIP64 ${label})`)
    }
    const value = safeUint64(field.readBigUInt64LE(at), label)
    at += 8
    return value
  }
  const uncompressedSize = sizes.uncomp === SENTINEL_32 ? next64('uncompressed size') : sizes.uncomp
  const compressedSize = sizes.comp === SENTINEL_32 ? next64('compressed size') : sizes.comp
  const localHeaderOffset =
    sizes.localOffset === SENTINEL_32 ? next64('local header offset') : sizes.localOffset
  return { uncompressedSize, compressedSize, localHeaderOffset }
}

function refuseUnsafePath(name: string) {
  if (name.includes('\0')) {
    throw new FileFormatError(`ZIP archive entry "${name}" contains a null byte and is refused`)
  }
  if (name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)) {
    throw new FileFormatError(`ZIP archive entry "${name}" uses an absolute path and is refused`)
  }
  const segments = name.split(/[\\/]/)
  if (segments.includes('..')) {
    throw new FileFormatError(`ZIP archive entry "${name}" contains path traversal ("..") and is refused`)
  }
}

async function parseCentralDirectory(
  handle: FileHandle,
  dir: DirectoryLocation,
  maxEntries: number,
): Promise<ZipEntry[]> {
  const cursor = new BufferedFileReader(handle, dir.cdOffset, dir.cdOffset + dir.cdSize)
  const entries: ZipEntry[] = []
  while (cursor.remaining > 0) {
    if (entries.length >= maxEntries) {
      throw new FileFormatError(`ZIP archive exceeds the ${maxEntries.toLocaleString('en')}-entry limit`)
    }
    entries.push(await readCentralHeader(cursor))
  }
  return entries
}

async function readCentralHeader(cursor: BufferedFileReader): Promise<ZipEntry> {
  const fixed = await cursor.read(46)
  if (fixed.readUInt32LE(0) !== CDH_SIGNATURE) {
    throw new FileFormatError('ZIP archive is corrupt (invalid Central Directory header signature)')
  }
  const flags = fixed.readUInt16LE(8)
  const method = fixed.readUInt16LE(10)
  const entryCrc = fixed.readUInt32LE(16)
  const comp32 = fixed.readUInt32LE(20)
  const uncomp32 = fixed.readUInt32LE(24)
  const nameLen = fixed.readUInt16LE(28)
  const extraLen = fixed.readUInt16LE(30)
  const commentLen = fixed.readUInt16LE(32)
  const diskStart = fixed.readUInt16LE(34)
  const localOff32 = fixed.readUInt32LE(42)
  const name = (await cursor.read(nameLen)).toString('utf8')
  const extra = extraLen > 0 ? await cursor.read(extraLen) : Buffer.alloc(0)
  if (commentLen > 0) cursor.skip(commentLen)
  refuseUnsafePath(name)
  const needsZip64 =
    uncomp32 === SENTINEL_32 ||
    comp32 === SENTINEL_32 ||
    localOff32 === SENTINEL_32 ||
    diskStart === SENTINEL_16
  const resolved = needsZip64
    ? parseZip64Extra(extra, { uncomp: uncomp32, comp: comp32, localOffset: localOff32, diskStart })
    : { uncompressedSize: uncomp32, compressedSize: comp32, localHeaderOffset: localOff32 }
  return {
    name,
    normalizedName: name.replaceAll('\\', '/'),
    flags,
    method,
    crc32: entryCrc,
    ...resolved,
  }
}

function isSkippedEntry(normalizedName: string): boolean {
  if (normalizedName === '' || normalizedName.endsWith('/')) return true
  return normalizedName === '__MACOSX' || normalizedName.startsWith('__MACOSX/')
}

function selectEntries(entries: ZipEntry[], pattern: string | undefined, maxUncompressedBytes: number) {
  const kept: ZipEntry[] = []
  let declaredUncompressed = 0
  for (const entry of entries) {
    if (isSkippedEntry(entry.normalizedName)) continue
    if (pattern !== undefined && !matchesGlob(entry.normalizedName, pattern)) continue
    validateEntry(entry)
    declaredUncompressed += entry.uncompressedSize
    if (declaredUncompressed > maxUncompressedBytes) {
      throw new FileFormatError(
        `ZIP archive uncompressed data exceeds the ${formatByteLimit(maxUncompressedBytes)} limit`,
      )
    }
    kept.push(entry)
  }
  return kept
}

function validateEntry(entry: ZipEntry) {
  if ((entry.flags & 0x0001) !== 0) {
    throw new FileFormatError(`ZIP archive entry "${entry.normalizedName}" is encrypted and cannot be read`)
  }
  if (entry.method !== 0 && entry.method !== 8) {
    throw new FileFormatError(
      `ZIP archive entry "${entry.normalizedName}" uses unsupported compression method ${entry.method}`,
    )
  }
}

function matchesGlob(name: string, pattern: string): boolean {
  const normalizedPattern = pattern.replaceAll('\\', '/').replace(/^\.\//, '')
  return matchSegments(name.split('/'), 0, normalizedPattern.split('/'), 0)
}

function matchSegments(name: string[], ni: number, pattern: string[], pi: number): boolean {
  while (pi < pattern.length) {
    const pat = pattern[pi] ?? ''
    if (pat === '**') {
      if (pi === pattern.length - 1) return true
      for (let skip = ni; skip <= name.length; skip++) {
        if (matchSegments(name, skip, pattern, pi + 1)) return true
      }
      return false
    }
    if (ni >= name.length) return false
    if (!matchSegment(name[ni] ?? '', pat)) return false
    ni++
    pi++
  }
  return ni === name.length
}

function matchSegment(text: string, pattern: string): boolean {
  let ti = 0
  let pi = 0
  let starPi = -1
  let starTi = 0
  while (ti < text.length) {
    const ch = pattern[pi]
    if (ch === '*') {
      starPi = pi++
      starTi = ti
    } else if (ch === '?' || ch === text[ti]) {
      ti++
      pi++
    } else if (starPi !== -1) {
      pi = starPi + 1
      ti = ++starTi
    } else {
      return false
    }
  }
  while (pattern[pi] === '*') pi++
  return pi === pattern.length
}
