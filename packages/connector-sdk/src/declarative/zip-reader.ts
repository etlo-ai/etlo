import { randomUUID } from 'node:crypto'
import { open, unlink, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, createInflateRaw } from 'node:zlib'
import type { ArchiveLimits } from '../connector.ts'
import { FileFormatError } from './csv-reader.ts'
import { MAX_ZIP_COMPRESSED_GB, MAX_ZIP_ENTRIES, MAX_ZIP_UNCOMPRESSED_GB } from './spec.ts'
import { formatByteLimit, readExact, readSelectedEntries, type ZipEntry } from './zip-directory.ts'

export type Bytes = Uint8Array<ArrayBuffer>

export interface ZipReadOptions {
  entry?: string
  limits: ArchiveLimits
  signal: AbortSignal
}

export interface ZipEntryStream {
  name: string
  stream: ReadableStream<Bytes>
}

export const ZIP_LIMITS: ArchiveLimits = {
  maxCompressedBytes: MAX_ZIP_COMPRESSED_GB * 1024 * 1024 * 1024,
  maxUncompressedBytes: MAX_ZIP_UNCOMPRESSED_GB * 1024 * 1024 * 1024,
  maxEntries: MAX_ZIP_ENTRIES,
}

const LFH_SIGNATURE = 0x04034b50
const READ_CHUNK_BYTES = 16 * 1024
const INFLATE_CHUNK_BYTES = 64 * 1024

export function isZipMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) return false
  const third = bytes[2]
  const fourth = bytes[3]
  return (third === 0x03 && fourth === 0x04) || (third === 0x05 && fourth === 0x06)
}

export class ByteBudget {
  private used = 0

  constructor(
    private readonly maxBytes: number,
    private readonly subject: string,
  ) {}

  consume(bytes: number) {
    this.used += bytes
    if (this.used <= this.maxBytes) return
    throw new FileFormatError(
      `${this.subject} uncompressed data exceeds the ${formatByteLimit(this.maxBytes)} limit`,
    )
  }
}

export function limitStreamBytes(
  stream: ReadableStream<Bytes>,
  budget: ByteBudget,
  signal: AbortSignal,
): ReadableStream<Bytes> {
  const reader = stream.getReader()
  return new ReadableStream<Bytes>({
    async pull(controller) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => {})
        controller.error(signal.reason)
        return
      }
      const next = await reader.read()
      if (next.done) {
        controller.close()
        return
      }
      try {
        budget.consume(next.value.length)
      } catch (error) {
        await reader.cancel(error).catch(() => {})
        controller.error(error)
        return
      }
      controller.enqueue(next.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

export async function* zipEntries(
  body: ReadableStream<Bytes>,
  options: ZipReadOptions,
): AsyncGenerator<ZipEntryStream> {
  const tempPath = join(tmpdir(), `etlo-zip-${randomUUID()}.zip`)
  const handle = await open(tempPath, 'wx+', 0o600)
  try {
    const fileSize = await spoolToHandle(body, handle, options.limits.maxCompressedBytes, options.signal)
    const selected = await readSelectedEntries(handle, fileSize, {
      entry: options.entry,
      maxEntries: options.limits.maxEntries,
      maxUncompressedBytes: options.limits.maxUncompressedBytes,
    })
    const budget = new ByteBudget(options.limits.maxUncompressedBytes, 'ZIP archive')
    for (const entry of selected) {
      options.signal.throwIfAborted()
      const stream = await openEntryStream(handle, fileSize, entry, budget, options.signal)
      yield { name: entry.normalizedName, stream }
    }
  } finally {
    await handle.close().catch(() => {})
    await unlink(tempPath).catch(() => {})
  }
}

async function writeAll(handle: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let written = 0
  while (written < data.length) {
    const result = await handle.write(data, written, data.length - written, position + written)
    written += result.bytesWritten
  }
}

async function spoolToHandle(
  body: ReadableStream<Bytes>,
  handle: FileHandle,
  maxCompressedBytes: number,
  signal: AbortSignal,
): Promise<number> {
  const reader = body.getReader()
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {})
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let total = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) return total
      const chunk = next.value
      if (total + chunk.length > maxCompressedBytes) {
        await reader.cancel().catch(() => {})
        throw new FileFormatError(
          `ZIP archive exceeds the ${formatByteLimit(maxCompressedBytes)} compressed size limit`,
        )
      }
      await writeAll(handle, chunk, total)
      total += chunk.length
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

async function openEntryStream(
  handle: FileHandle,
  fileSize: number,
  entry: ZipEntry,
  budget: ByteBudget,
  signal: AbortSignal,
): Promise<ReadableStream<Bytes>> {
  if (entry.localHeaderOffset + 30 > fileSize) {
    throw new FileFormatError(`ZIP archive entry "${entry.normalizedName}" header extends past end of file`)
  }
  const lfh = await readExact(handle, entry.localHeaderOffset, 30)
  if (lfh.readUInt32LE(0) !== LFH_SIGNATURE) {
    throw new FileFormatError(`ZIP archive entry "${entry.normalizedName}" has an invalid local header`)
  }
  const dataOffset = entry.localHeaderOffset + 30 + lfh.readUInt16LE(26) + lfh.readUInt16LE(28)
  if (dataOffset + entry.compressedSize > fileSize) {
    throw new FileFormatError(`ZIP archive entry "${entry.normalizedName}" data extends past end of file`)
  }
  if (entry.method === 0) return storedStream(handle, dataOffset, entry, budget, signal)
  return deflatedStream(handle, dataOffset, entry, budget, signal)
}

function copyBytes(chunk: Uint8Array): Bytes {
  const out = new Uint8Array(new ArrayBuffer(chunk.length))
  out.set(chunk)
  return out
}

function storedStream(
  handle: FileHandle,
  dataOffset: number,
  entry: ZipEntry,
  budget: ByteBudget,
  signal: AbortSignal,
): ReadableStream<Bytes> {
  let offset = dataOffset
  let remaining = entry.compressedSize
  let runningCrc = 0
  return new ReadableStream<Bytes>({
    async pull(controller) {
      if (signal.aborted) {
        controller.error(signal.reason)
        return
      }
      if (remaining === 0) {
        verifyCrc(entry, runningCrc)
        controller.close()
        return
      }
      const size = Math.min(INFLATE_CHUNK_BYTES, remaining)
      const chunk = await readExact(handle, offset, size)
      offset += size
      remaining -= size
      budget.consume(size)
      runningCrc = crc32(chunk, runningCrc)
      controller.enqueue(copyBytes(chunk))
    },
  })
}

function deflatedStream(
  handle: FileHandle,
  dataOffset: number,
  entry: ZipEntry,
  budget: ByteBudget,
  signal: AbortSignal,
): ReadableStream<Bytes> {
  const inflate = createInflateRaw({ chunkSize: INFLATE_CHUNK_BYTES })
  const ready: Bytes[] = []
  let offset = dataOffset
  let remaining = entry.compressedSize
  let runningCrc = 0
  let ended = false
  let finished = false
  let failed: unknown
  let wake = () => {}

  const fail = (error: unknown) => {
    if (failed === undefined) failed = error
    if (!inflate.destroyed) inflate.destroy()
    wake()
  }

  const onAbort = () => fail(signal.reason)
  signal.addEventListener('abort', onAbort, { once: true })

  inflate.on('data', (chunk: Buffer) => {
    if (failed !== undefined) return
    try {
      budget.consume(chunk.length)
      runningCrc = crc32(chunk, runningCrc)
      ready.push(copyBytes(chunk))
    } catch (error) {
      fail(error)
    }
  })
  inflate.on('error', (error: Error) => fail(error))
  inflate.on('end', () => {
    finished = true
    wake()
  })
  inflate.on('close', () => wake())

  const stepInflate = async () => {
    if (signal.aborted) {
      fail(signal.reason)
      return false
    }
    if (remaining > 0) {
      const size = Math.min(READ_CHUNK_BYTES, remaining)
      const chunk = await readExact(handle, offset, size)
      offset += size
      remaining -= size
      await new Promise<void>((resolve) => {
        wake = resolve
        inflate.write(chunk, () => resolve())
      })
      return true
    }
    if (ended) return false
    ended = true
    await new Promise<void>((resolve) => {
      wake = resolve
      inflate.end()
    })
    return true
  }

  const cleanup = () => {
    signal.removeEventListener('abort', onAbort)
    if (!inflate.destroyed) inflate.destroy()
  }

  return new ReadableStream<Bytes>({
    async pull(controller) {
      while (ready.length === 0 && !finished && failed === undefined) {
        if (!(await stepInflate())) break
      }
      if (failed !== undefined) {
        cleanup()
        controller.error(failed)
        return
      }
      for (const next of ready.splice(0)) controller.enqueue(next)
      if (finished) {
        cleanup()
        verifyCrc(entry, runningCrc)
        controller.close()
      }
    },
    cancel() {
      cleanup()
    },
  })
}

function verifyCrc(entry: ZipEntry, actual: number) {
  if (actual >>> 0 === entry.crc32 >>> 0) return
  throw new FileFormatError(
    `ZIP archive entry "${entry.normalizedName}" failed CRC-32 check (corrupt archive)`,
  )
}
