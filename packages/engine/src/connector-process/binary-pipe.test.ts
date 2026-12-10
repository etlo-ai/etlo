import { afterEach, describe, expect, test } from 'bun:test'
import { encodeColumnarFrame, type WireColumnBatch } from '@etlo/connector-sdk'
import { cleanup, onCleanup } from '../testing/harness.ts'
import { BinaryFrameChannel } from './binary-pipe.ts'
import { CallInbox } from './call-inbox.ts'

afterEach(cleanup)

function pipeEnvelope(callId: number, seq: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + payload.byteLength)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, 0x434c5445, true)
  dv.setUint32(4, payload.byteLength, true)
  dv.setUint32(8, callId, true)
  dv.setUint32(12, seq, true)
  out.set(payload, 16)
  return out
}

function sampleBatch(value: bigint): WireColumnBatch {
  return {
    rowCount: 1,
    columns: [
      {
        name: 'id',
        type: 'BIGINT',
        data: { kind: 'bigint', values: new BigInt64Array([value]), nulls: null },
      },
    ],
  }
}

function openPipePair(
  onCorrupt: (error: Error) => void = () => {},
  limits?: { maxArrivedFrames: number; maxArrivedBytes: number; maxDiscardedSeqs?: number },
) {
  const writer = Bun.spawn(
    [
      process.execPath,
      '-e',
      'const fs = require("node:fs"); for await (const chunk of Bun.stdin.stream()) fs.writeSync(3, chunk); fs.closeSync(3);',
    ],
    { stdio: ['pipe', 'ignore', 'ignore', 'pipe'] },
  )
  const fd = (writer.stdio as unknown[])[3] as number
  const pipe = new BinaryFrameChannel(fd, onCorrupt, limits)
  onCleanup(async () => {
    try {
      await writer.stdin.end()
    } catch {}
    writer.kill('SIGKILL')
    await writer.exited
    await pipe.done
  })
  return {
    pipe,
    send: (callId: number, seq: number, payload: Uint8Array) => {
      void writer.stdin.write(pipeEnvelope(callId, seq, payload))
    },
    close: async () => {
      await writer.stdin.end()
      await writer.exited
      await pipe.done
    },
  }
}

describe.skipIf(process.platform === 'win32')('BinaryFrameChannel and CallInbox', () => {
  test('drops a late frame cleanly when discard(seq) is called before arrival', async () => {
    const { pipe, send, close } = openPipePair()
    pipe.discard(1)
    send(1, 1, new Uint8Array([1, 2, 3, 4]))
    send(1, 2, new Uint8Array([5, 6, 7, 8]))

    const second = await pipe.take(2, new AbortController().signal)
    expect([...second]).toEqual([5, 6, 7, 8])
    expect(pipe.bufferedFrames).toBe(0)
    expect(pipe.bufferedBytes).toBe(0)
    await close()
  })

  test('fails and closes the pipe when unsolicited unread frames exceed the frame cap', async () => {
    const corrupt = Promise.withResolvers<Error>()
    const { pipe, send } = openPipePair((error) => corrupt.resolve(error))
    const payload = new Uint8Array(64)
    for (let seq = 1; seq <= 33; seq++) send(1, seq, payload)

    const error = await corrupt.promise
    await pipe.done
    expect(error.message).toMatch(/unread binary batches|buffer limit/i)
    expect(pipe.bufferedFrames).toBe(0)
    expect(pipe.bufferedBytes).toBe(0)
    await expect(pipe.take(1, new AbortController().signal)).rejects.toThrow(error.message)
  })

  test('fails and closes the pipe when unsolicited unread frames exceed the byte cap', async () => {
    const corrupt = Promise.withResolvers<Error>()
    const { pipe, send } = openPipePair((error) => corrupt.resolve(error), {
      maxArrivedFrames: 32,
      maxArrivedBytes: 256,
    })
    send(1, 1, new Uint8Array(200))
    send(1, 2, new Uint8Array(200))

    const error = await corrupt.promise
    await pipe.done
    expect(error.message).toMatch(/unread binary batches|buffer limit/i)
    expect(pipe.bufferedFrames).toBe(0)
    expect(pipe.bufferedBytes).toBe(0)
  })

  test('drops in-flight frames on an aborted CallInbox that settles with done so subsequent calls stay clean', async () => {
    const { pipe, send, close } = openPipePair()
    const abortedInbox = new CallInbox(pipe)
    abortedInbox.pushBinaryPending(1)
    abortedInbox.discardPendingBinary()
    abortedInbox.pushBinaryPending(2)
    abortedInbox.settle({ result: undefined })

    send(1, 1, encodeColumnarFrame(sampleBatch(10n)))
    send(1, 2, encodeColumnarFrame(sampleBatch(20n)))

    const nextInbox = new CallInbox(pipe)
    nextInbox.pushBinaryPending(3)
    nextInbox.settle({ result: undefined })
    send(2, 3, encodeColumnarFrame(sampleBatch(30n)))

    const message = await nextInbox.next()
    expect(message?.type).toBe('columns')
    expect(await nextInbox.next()).toBeNull()
    expect(pipe.bufferedFrames).toBe(0)
    expect(pipe.bufferedBytes).toBe(0)
    await close()
  })

  test('drops a frame whose active take() was aborted before the pipe delivered it', async () => {
    const { pipe, send, close } = openPipePair()
    const inbox = new CallInbox(pipe)
    inbox.pushBinaryPending(1)
    const pending = inbox.next()
    inbox.discardPendingBinary()
    inbox.settle({ result: undefined })
    await expect(pending).rejects.toThrow()

    send(1, 1, encodeColumnarFrame(sampleBatch(10n)))
    send(2, 2, encodeColumnarFrame(sampleBatch(20n)))
    const nextInbox = new CallInbox(pipe)
    nextInbox.pushBinaryPending(2)
    nextInbox.settle({ result: undefined })

    const message = await nextInbox.next()
    expect(message?.type).toBe('columns')
    expect(pipe.bufferedFrames).toBe(0)
    expect(pipe.bufferedBytes).toBe(0)
    await close()
  })

  test('fails and closes the pipe when orphan discarded batch references exceed the limit', async () => {
    const corrupt = Promise.withResolvers<Error>()
    const { pipe, close } = openPipePair((error) => corrupt.resolve(error), {
      maxArrivedFrames: 4,
      maxArrivedBytes: 1024 * 1024,
      maxDiscardedSeqs: 3,
    })

    pipe.discard(101)
    pipe.discard(102)
    pipe.discard(103)
    pipe.discard(104)

    const error = await corrupt.promise
    expect(error.message).toMatch(/discarded binary batch references|pipe limit/i)
    await close()
  })

  test('delivers leading checkpoints before error on settle({ error }) without skipping over discarded data batches', async () => {
    const inbox = new CallInbox(null)
    inbox.push({ type: 'checkpoint', state: { partitions: {} } })
    inbox.pushRecordsJson('[{"id":1}]')
    inbox.push({ type: 'checkpoint', state: { cursor: 'after-discarded-rows' } })
    inbox.settle({ error: new Error('export job failed') })

    expect(await inbox.next()).toEqual({ type: 'checkpoint', state: { partitions: {} } })
    await expect(inbox.next()).rejects.toThrow('export job failed')
  })
})
