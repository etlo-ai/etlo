import { postgresEpochUnixMicros } from './epoch.ts'
import type { WalPosition } from './position.ts'

const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true })

export class ByteReader {
  private offset = 0
  private readonly view: DataView

  constructor(
    private readonly bytes: Uint8Array,
    private readonly what: string,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  uint8(): number {
    return this.view.getUint8(this.claim(1))
  }

  int16(): number {
    return this.view.getInt16(this.claim(2))
  }

  int32(): number {
    return this.view.getInt32(this.claim(4))
  }

  uint32(): number {
    return this.view.getUint32(this.claim(4))
  }

  position(): WalPosition {
    return this.view.getBigUint64(this.claim(8))
  }

  timestampUnixMicros(): bigint {
    return this.view.getBigInt64(this.claim(8)) + postgresEpochUnixMicros
  }

  bytesOf(length: number): Uint8Array {
    const start = this.claim(length)
    return this.bytes.slice(start, start + length)
  }

  text(length: number): string {
    const start = this.claim(length)
    return textDecoder.decode(this.bytes.subarray(start, start + length))
  }

  string(): string {
    const end = this.bytes.indexOf(0, this.offset)
    if (end === -1) throw this.endedEarly()
    const value = textDecoder.decode(this.bytes.subarray(this.offset, end))
    this.offset = end + 1
    return value
  }

  skip(length: number) {
    this.claim(length)
  }

  rest(): Uint8Array {
    return this.bytesOf(this.bytes.length - this.offset)
  }

  restView(): Uint8Array {
    const start = this.claim(this.bytes.length - this.offset)
    return this.bytes.subarray(start)
  }

  private claim(length: number): number {
    if (this.offset + length > this.bytes.length) throw this.endedEarly()
    const start = this.offset
    this.offset += length
    return start
  }

  private endedEarly() {
    return new Error(
      `A ${this.what} of ${this.bytes.length} bytes ended before all its fields were read: the stream was cut or isn't pgoutput protocol version 1.`,
    )
  }
}
