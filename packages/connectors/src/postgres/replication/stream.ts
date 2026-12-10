import type { Duplex } from 'node:stream'
import type { Database } from '../database.ts'
import type { ReplicationFrame } from './messages.ts'
import { parseReplicationFrame } from './parse.ts'
import { formatWalPosition, type WalPosition } from './position.ts'
import { encodeStandbyStatus } from './status.ts'

export type Received = { kind: 'frame'; frame: ReplicationFrame } | { kind: 'quiet' }

const MOST_FRAMES_HELD = 2_000

const END_WAIT_MS = 5_000

const PROTOCOL_VERSION = '1'

const unixMicrosNow = () => BigInt(Date.now()) * 1000n

export class ReplicationStream {
  private frames: Uint8Array[] = []
  private head = 0
  private failed: Error | null = null
  private ended = false
  private closing = false
  private wake: (() => void) | null = null
  private received: WalPosition = 0n

  private constructor(private readonly copy: Duplex) {
    copy.on('data', (chunk: Uint8Array) => {
      this.frames.push(chunk)
      if (this.frames.length - this.head >= MOST_FRAMES_HELD) copy.pause()
      this.woken()
    })
    copy.on('error', (error: Error) => {
      this.failed = error
      this.woken()
    })
    copy.on('end', () => {
      this.ended = true
      this.woken()
    })
  }

  static start(replication: Database, slot: string, publication: string, from: WalPosition) {
    const options = `proto_version '${PROTOCOL_VERSION}', publication_names '"${publication}"'`
    const command = `START_REPLICATION SLOT "${slot}" LOGICAL ${formatWalPosition(from)} (${options})`
    return new ReplicationStream(replication.copyBoth(command))
  }

  async next(quietMs: number): Promise<Received> {
    for (;;) {
      if (this.failed) throw this.failed
      const bytes = this.takeFrame()
      if (bytes) {
        if (this.frames.length - this.head < MOST_FRAMES_HELD / 2) this.copy.resume()
        const frame = parseReplicationFrame(bytes)
        const end = frame.type === 'keepalive' ? frame.serverEndPosition : frame.startPosition
        if (end > this.received) this.received = end
        return { kind: 'frame', frame }
      }
      if (this.ended) throw new Error('Postgres ended the replication stream before the read was done')
      const woke = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), quietMs)
        this.wake = () => {
          clearTimeout(timer)
          resolve(true)
        }
      })
      if (!woke) return { kind: 'quiet' }
    }
  }

  acknowledge(flushed: WalPosition, replyRequested: boolean) {
    if (this.closing || this.ended || this.failed) return
    const written = this.received > flushed ? this.received : flushed
    const status = encodeStandbyStatus({
      writtenPosition: written,
      flushedPosition: flushed,
      appliedPosition: flushed,
      sentAtUnixMicros: unixMicrosNow(),
      replyRequested,
    })
    this.copy.write(Buffer.from(status))
  }

  async end() {
    if (this.failed || this.ended) return
    this.closing = true
    const finished = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, END_WAIT_MS)
      this.copy.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      this.copy.once('finish', () => {
        clearTimeout(timer)
        resolve()
      })
    })
    this.copy.resume()
    this.copy.end()
    await finished
  }

  private takeFrame(): Uint8Array | undefined {
    if (this.head >= this.frames.length) return undefined
    const bytes = this.frames[this.head]
    this.head++
    if (this.head === this.frames.length) {
      this.frames.length = 0
      this.head = 0
    } else if (this.head >= 64 && this.head * 2 >= this.frames.length) {
      this.frames = this.frames.slice(this.head)
      this.head = 0
    }
    return bytes
  }

  private woken() {
    const wake = this.wake
    this.wake = null
    wake?.()
  }
}
