import { closeSync } from 'node:fs'
import { ColumnarFrameReader, type PipeFrame } from '@etlo/connector-sdk'

const MAX_ARRIVED_FRAMES = 32
const MAX_ARRIVED_BYTES = 256 * 1024 * 1024
const MAX_DISCARDED_SEQS = 256

interface BinaryPipeLimits {
  readonly maxArrivedFrames: number
  readonly maxArrivedBytes: number
  readonly maxDiscardedSeqs: number
}

const DEFAULT_LIMITS: BinaryPipeLimits = {
  maxArrivedFrames: MAX_ARRIVED_FRAMES,
  maxArrivedBytes: MAX_ARRIVED_BYTES,
  maxDiscardedSeqs: MAX_DISCARDED_SEQS,
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Aborted'))
}

export class BinaryFrameChannel {
  private readonly arrived = new Map<number, Uint8Array>()
  private readonly waiters = new Map<number, ReturnType<typeof Promise.withResolvers<Uint8Array>>>()
  private readonly discarded = new Set<number>()
  private readonly limits: BinaryPipeLimits
  private arrivedBytes = 0
  private closed = false
  private closeError: Error | null = null
  readonly done: Promise<void>

  constructor(
    private readonly fd: number,
    private readonly onCorrupt: (error: Error) => void,
    limits: Partial<BinaryPipeLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits }
    this.done = this.pump()
  }

  get bufferedFrames() {
    return this.arrived.size
  }

  get bufferedBytes() {
    return this.arrivedBytes
  }

  private async pump() {
    const reader = new ColumnarFrameReader()
    try {
      for await (const chunk of Bun.file(this.fd).stream()) {
        for (const frame of reader.push(chunk)) {
          if (this.closed) return
          this.deliver(frame)
        }
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error))
      this.closeError ??= failure
      this.onCorrupt(failure)
    } finally {
      this.closed = true
      try {
        closeSync(this.fd)
      } catch {}
      const reason =
        this.closeError ?? new Error('The connector binary stream closed before its batch arrived')
      for (const waiter of this.waiters.values()) waiter.reject(reason)
      this.waiters.clear()
      this.arrived.clear()
      this.arrivedBytes = 0
      this.discarded.clear()
    }
  }

  private deliver(frame: PipeFrame) {
    if (this.discarded.delete(frame.seq)) return
    const waiter = this.waiters.get(frame.seq)
    if (waiter) {
      this.waiters.delete(frame.seq)
      waiter.resolve(frame.payload)
      return
    }
    const existing = this.arrived.get(frame.seq)
    const nextBytes = this.arrivedBytes - (existing?.byteLength ?? 0) + frame.payload.byteLength
    const nextFrames = existing ? this.arrived.size : this.arrived.size + 1
    if (nextFrames > this.limits.maxArrivedFrames || nextBytes > this.limits.maxArrivedBytes) {
      throw new Error(
        `The connector sent too many unread binary batches (${nextFrames} frames, ${nextBytes} bytes), exceeding the pipe buffer limit. Stop the connector and check that it honors batch backpressure.`,
      )
    }
    this.arrived.set(frame.seq, frame.payload)
    this.arrivedBytes = nextBytes
  }

  take(seq: number, signal: AbortSignal): Promise<Uint8Array> {
    if (signal.aborted) {
      this.discard(seq)
      return Promise.reject(abortReason(signal))
    }
    const ready = this.arrived.get(seq)
    if (ready !== undefined) {
      this.arrived.delete(seq)
      this.arrivedBytes -= ready.byteLength
      return Promise.resolve(ready)
    }
    if (this.closed) {
      return Promise.reject(
        this.closeError ?? new Error('The connector binary stream closed before its batch arrived'),
      )
    }
    const deferred = Promise.withResolvers<Uint8Array>()
    this.waiters.set(seq, deferred)
    const onAbort = () => {
      if (!this.waiters.delete(seq)) return
      this.markDiscarded(seq)
      deferred.reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    return deferred.promise.finally(() => signal.removeEventListener('abort', onAbort))
  }

  private markDiscarded(seq: number) {
    if (this.closed) return
    this.discarded.add(seq)
    if (this.discarded.size > this.limits.maxDiscardedSeqs) {
      const error = new Error(
        `The connector sent too many discarded binary batch references (${this.discarded.size}), exceeding the pipe limit. Stop the connector and check that it honors batch protocol.`,
      )
      this.fail(error)
      this.onCorrupt(error)
    }
  }

  discard(seq: number) {
    const existing = this.arrived.get(seq)
    if (existing !== undefined) {
      this.arrived.delete(seq)
      this.arrivedBytes -= existing.byteLength
      return
    }
    const waiter = this.waiters.get(seq)
    if (waiter) {
      this.waiters.delete(seq)
      waiter.reject(new Error('The engine stopped reading'))
    }
    this.markDiscarded(seq)
  }

  fail(error: Error) {
    this.closed = true
    this.closeError ??= error
    for (const waiter of this.waiters.values()) waiter.reject(error)
    this.waiters.clear()
    this.arrived.clear()
    this.arrivedBytes = 0
    this.discarded.clear()
  }
}
