import { decodeColumnarFrame } from '@etlo/connector-sdk'
import type { BatchMessage } from '../connector-side/protocol.ts'
import { Waiter } from '../connector-side/waiter.ts'
import type { BinaryFrameChannel } from './binary-pipe.ts'

export type CallOutcome = { result: unknown } | { error: Error }

type AfterTaken = () => void

type QueuedPayload =
  | { kind: 'message'; message: BatchMessage }
  | { kind: 'recordsJson'; json: string }
  | { kind: 'binaryPending'; seq: number }
  | { kind: 'binaryFrame'; frame: Uint8Array }

interface QueuedBatch {
  payload: QueuedPayload
  afterTaken: AfterTaken[]
}

function decodedBatchMessage(frame: Uint8Array): BatchMessage {
  const { batch, stream } = decodeColumnarFrame(frame)
  return stream === undefined ? { type: 'columns', batch } : { type: 'columns', stream, batch }
}

export class CallInbox {
  private readonly batches: QueuedBatch[] = []
  private withReader: AfterTaken[] | null = null
  private outcome: CallOutcome | null = null
  private discarded = false
  private readonly arrivals = new Waiter()
  readonly over = new AbortController()
  private readonly failed = new AbortController()

  constructor(private readonly binaryPipe: BinaryFrameChannel | null) {}

  get settled() {
    return this.outcome !== null
  }

  push(message: BatchMessage) {
    if (this.discarded) return
    this.batches.push({ payload: { kind: 'message', message }, afterTaken: [] })
    this.arrivals.wake()
  }

  pushRecordsJson(json: string) {
    if (this.discarded) return
    this.batches.push({ payload: { kind: 'recordsJson', json }, afterTaken: [] })
    this.arrivals.wake()
  }

  pushBinaryPending(seq: number) {
    if (this.outcome !== null || this.discarded) {
      this.binaryPipe?.discard(seq)
      return
    }
    this.batches.push({ payload: { kind: 'binaryPending', seq }, afterTaken: [] })
    this.arrivals.wake()
  }

  pushBinaryFrame(frame: Uint8Array) {
    if (this.discarded) return
    this.batches.push({ payload: { kind: 'binaryFrame', frame }, afterTaken: [] })
    this.arrivals.wake()
  }

  whenTaken(heard: AfterTaken) {
    const held = this.batches.at(-1)?.afterTaken ?? this.withReader
    if (held) held.push(heard)
    else heard()
  }

  private readerDone() {
    const heard = this.withReader ?? []
    this.withReader = null
    for (const run of heard) run()
  }

  settle(outcome: CallOutcome) {
    if (this.outcome) return
    this.outcome = outcome
    if ('error' in outcome) {
      this.discarded = true
      this.failed.abort(outcome.error)
      this.discardDataKeepCheckpoints()
    } else if (this.discarded) {
      this.clearBinaryQueue()
    }
    this.over.abort()
    this.arrivals.wake()
  }

  discardPendingBinary() {
    this.discarded = true
    this.failed.abort(new Error('The engine stopped reading'))
    this.clearBinaryQueue()
  }

  private discardDataKeepCheckpoints() {
    const leadingCheckpoints: QueuedBatch[] = []
    let seenNonCheckpoint = false
    for (const batch of this.batches) {
      if (batch.payload.kind === 'binaryPending') {
        seenNonCheckpoint = true
        this.binaryPipe?.discard(batch.payload.seq)
      } else if (
        !seenNonCheckpoint &&
        batch.payload.kind === 'message' &&
        batch.payload.message.type === 'checkpoint'
      ) {
        leadingCheckpoints.push(batch)
      } else {
        seenNonCheckpoint = true
      }
    }
    this.batches.length = 0
    this.batches.push(...leadingCheckpoints)
  }

  private clearBinaryQueue() {
    for (const batch of this.batches) {
      if (batch.payload.kind === 'binaryPending') this.binaryPipe?.discard(batch.payload.seq)
    }
    this.batches.length = 0
  }

  async next(): Promise<BatchMessage | null> {
    this.readerDone()
    for (;;) {
      const batch = this.batches.shift()
      if (batch) {
        this.withReader = batch.afterTaken
        return this.materialize(batch.payload)
      }
      if (this.outcome) {
        await this.result()
        return null
      }
      await this.arrivals.next()
    }
  }

  private async materialize(payload: QueuedPayload): Promise<BatchMessage> {
    switch (payload.kind) {
      case 'message':
        return payload.message
      case 'recordsJson':
        return { type: 'records', records: JSON.parse(payload.json) as Record<string, unknown>[] }
      case 'binaryFrame':
        return decodedBatchMessage(payload.frame)
      case 'binaryPending': {
        if (!this.binaryPipe) {
          throw new Error('The connector sent a binary batch reference without an open binary pipe')
        }
        try {
          const frame = await this.binaryPipe.take(payload.seq, this.failed.signal)
          return decodedBatchMessage(frame)
        } catch (pipeError) {
          await this.result()
          throw pipeError
        }
      }
    }
  }

  async result() {
    const outcome = await this.finished()
    if ('error' in outcome) throw outcome.error
    return outcome.result
  }

  async finished() {
    while (!this.outcome) await this.arrivals.next()
    return this.outcome
  }
}
