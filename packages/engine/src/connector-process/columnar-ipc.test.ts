import { afterEach, describe, expect, test } from 'bun:test'
import {
  ColumnarFrameReader,
  CommittedStates,
  decodeColumnarFrame,
  wireBatchToRecords,
  type CallContext,
  type ReadMessage,
  type SourceReadMessage,
} from '@etlo/connector-sdk'
import { ConnectorProcess, SYNC_WINDOW } from '../connector-side/connector-process.ts'
import type { FromConnector } from '../connector-side/protocol.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { connectors } from '../testing/connectors.ts'
import {
  cleanup,
  InProcessLauncher,
  openTestEngine,
  owner,
  testConnectorEntry,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { limits, withoutStalls } from './isolation-fixtures.ts'
import { SubprocessLauncher } from './subprocess-launcher.ts'

afterEach(cleanup)

const inProcess = new InProcessLauncher(connectors)
const subprocess = new SubprocessLauncher({ testEntry: testConnectorEntry })

function start(config: Record<string, unknown> = {}): SessionStart {
  return {
    config,
    secrets: {},
    hosts: [],
    hostKeys: {},
    guard: { allowPrivateNetwork: true, networkAccess: 'private' },
    fileAccess: 'process',
    limits: {},
  }
}

function context(log: (line: string) => void = () => {}): CallContext {
  return {
    secrets: {},
    signal: new AbortController().signal,
    log,
    debug: () => {},
  }
}

describe('columnar binary IPC transport', () => {
  test('read and readSource columnar batches round-trip identically in exact FIFO order with checkpoints', async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_columnar' }
    const readWith = async (launcher: typeof inProcess | typeof subprocess) => {
      const session = await launcher.open(target, start({ mode: 'full' }))
      try {
        const ctx = context()
        const [stream] = await session.discover(ctx, { landed: [] })
        const messages: ReadMessage[] = []
        for await (const msg of session.read(ctx, { stream: stream!, state: undefined })) messages.push(msg)
        return messages
      } finally {
        await session.close()
      }
    }

    const local = await readWith(inProcess)
    const isolated = await readWith(subprocess)

    expect(isolated.map((m) => m.type)).toEqual(['columns', 'checkpoint', 'columns', 'checkpoint'])
    expect(local.map((m) => m.type)).toEqual(['columns', 'checkpoint', 'columns', 'checkpoint'])
    const localRecords = local.flatMap((m) => (m.type === 'columns' ? wireBatchToRecords(m.batch) : [m]))
    const isolatedRecords = isolated.flatMap((m) =>
      m.type === 'columns' ? wireBatchToRecords(m.batch) : [m],
    )
    expect(isolatedRecords).toEqual(localRecords)

    const session = await subprocess.open(target, start({ mode: 'source' }))
    const committed = new CommittedStates()
    try {
      const ctx = context()
      const streams = await session.discover(ctx, { landed: [] })
      const sourceMessages: SourceReadMessage[] = []
      for await (const msg of session.readSource(ctx, {
        streams,
        state: undefined,
        committed,
        approval: { status: 'not-approved' },
        missedChanges: [],
      })) {
        sourceMessages.push(msg)
        if (msg.type === 'checkpoint') committed.committed(msg.state)
      }
      expect(sourceMessages.map((m) => m.type)).toEqual([
        'snapshot',
        'columns',
        'checkpoint',
        'columns',
        'snapshot-end',
        'checkpoint',
      ])
      const batches = sourceMessages.filter((m) => m.type === 'columns')
      expect(batches.map((b) => [b.stream, b.batch.rowCount])).toEqual([
        ['items', 2],
        ['items', 2],
      ])
    } finally {
      committed.end()
      await session.close()
    }
  })

  test('applies identical SYNC_WINDOW backpressure and supports early abort on columnar streams', async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_columnar' }
    const sent: string[] = []
    const session = await subprocess.open(target, start({ mode: 'backpressure', pages: 12 }))
    try {
      const ctx = context((line) => sent.push(line))
      const [stream] = await session.discover(ctx, { landed: [] })
      const iterator = session.read(ctx, { stream: stream!, state: undefined })[Symbol.asyncIterator]()
      const first = await iterator.next()
      expect(first.done).toBe(false)
      expect(first.value?.type).toBe('columns')
      await until(
        () => sent.length,
        (count) => count >= SYNC_WINDOW,
      )
      expect(sent.length).toBeLessThanOrEqual(SYNC_WINDOW)
      await iterator.return?.()

      const secondRead: ReadMessage[] = []
      for await (const msg of session.read(ctx, { stream: stream!, state: undefined })) secondRead.push(msg)
      expect(secondRead.filter((m) => m.type === 'columns')).toHaveLength(12)
    } finally {
      await session.close()
    }
  })

  test('falls back to IPC batchColumns when binary pipe is not attached', async () => {
    const sent: FromConnector[] = []
    let done: (() => void) | undefined
    const finished = new Promise<void>((resolve) => {
      done = resolve
    })
    const side = new ConnectorProcess(
      connectors,
      (message) => {
        sent.push(message)
        if (message.type === 'batch' || message.type === 'batchColumns') {
          side.receive({ type: 'ack', call: message.call })
        }
        if (message.type === 'done' || message.type === 'failed') done?.()
      },
      () => {},
    )
    side.receive({
      type: 'start',
      target: { kind: 'builtin', id: 'test_columnar' },
      start: start({ mode: 'full' }),
    })
    side.receive({
      type: 'call',
      call: 1,
      context: { number: 1 },
      method: 'read',
      request: {
        stream: { name: 'items', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'BIGINT' } },
        state: undefined,
      },
    })
    await finished
    expect(sent.some((m) => m.type === 'batchColumns')).toBe(true)
    expect(sent.some((m) => m.type === 'batchBin')).toBe(false)
  })

  test('writes framed pipe envelopes and batchBin tokens when binary pipe is enabled, and lands exact values in DuckDB', async () => {
    const sent: FromConnector[] = []
    const envelopes: Uint8Array[] = []
    let done: (() => void) | undefined
    const finished = new Promise<void>((resolve) => {
      done = resolve
    })
    const side = new ConnectorProcess(
      connectors,
      (message) => {
        sent.push(message)
        if (message.type === 'batch' || message.type === 'batchBin' || message.type === 'batchColumns') {
          side.receive({ type: 'ack', call: message.call })
        }
        if (message.type === 'done' || message.type === 'failed') done?.()
      },
      () => {},
      async (envelope) => {
        envelopes.push(envelope)
      },
    )
    side.receive({
      type: 'start',
      target: { kind: 'builtin', id: 'test_columnar' },
      start: start({ mode: 'full' }),
      binaryPipe: true,
    })
    side.receive({
      type: 'call',
      call: 1,
      context: { number: 1 },
      method: 'read',
      request: {
        stream: { name: 'items', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'BIGINT' } },
        state: undefined,
      },
    })
    await finished
    expect(sent.filter((m) => m.type === 'batchBin')).toHaveLength(2)
    expect(sent.some((m) => m.type === 'batchColumns')).toBe(false)
    expect(envelopes).toHaveLength(2)
    const reader = new ColumnarFrameReader()
    const frames = envelopes.flatMap((chunk) => reader.push(chunk))
    expect(frames.map((frame) => decodeColumnarFrame(frame.payload).batch.rowCount)).toEqual([3, 2])

    const engine = await openTestEngine({ connectors, subprocess: true })
    await workspaceOf(engine).saveSource({
      id: 'col_full',
      name: 'col_full',
      connector: 'test_columnar',
      config: { mode: 'full' },
    })
    const outcome = await engine.sync(owner, 'col_full')
    expect(outcome).toMatchObject({ status: 'succeeded', records: 5, errorRows: 0 })
    const landed = await engine.query(
      owner,
      `select id::int as id, ts::varchar as ts, price::varchar as price, hex(bytes) as bytes, note, doc::varchar as doc
       from col_full.items order by id`,
    )
    expect(landed.rows[0]).toEqual({
      id: 1,
      ts: '2026-03-04 05:06:07.000001',
      price: '1.1234',
      bytes: '00FF10',
      note: 'Grüße_1',
      doc: '{"big":12345678901234567890,"n":1}',
    })
    expect(landed.rows[1]).toEqual({
      id: 2,
      ts: '2026-03-04 05:06:07.000002',
      price: '2.1234',
      bytes: '',
      note: '',
      doc: null,
    })
  })

  test('crash, stall, abort, and memory-cap isolation hold for columnar batches', async () => {
    const engine = await openTestEngine({ connectors, limits, subprocess: true })
    await workspaceOf(engine).saveSource({
      id: 'col_crash',
      name: 'col_crash',
      connector: 'test_columnar',
      config: { mode: 'crash' },
    })
    const crashed = await engine.sync(owner, 'col_crash')
    expect(crashed.status).toBe('partial')
    expect(crashed.error).toStartWith(
      'more failed: The connector process exited unexpectedly (signal SIGKILL)',
    )
    const [crashRun] = await engine.syncHistory(owner, 'col_crash', 1)
    expect(crashRun?.streams?.map(({ stream, status }) => [stream, status])).toEqual([
      ['items', 'succeeded'],
      ['more', 'failed'],
      ['after', 'succeeded'],
    ])

    await workspaceOf(engine).saveSource({
      id: 'col_stall',
      name: 'col_stall',
      connector: 'test_columnar',
      config: { mode: 'stall' },
    })
    const stalled = await engine.sync(owner, 'col_stall')
    expect(stalled).toMatchObject({
      status: 'failed',
      error: `items failed: no progress for ${limits.stallAfterMs} ms`,
    })

    const noStallEngine = await openTestEngine({
      connectors,
      limits: { ...limits, ...withoutStalls },
      subprocess: true,
    })
    await workspaceOf(noStallEngine).saveSource({
      id: 'col_abort',
      name: 'col_abort',
      connector: 'test_columnar',
      config: { mode: 'stall' },
    })
    await noStallEngine.startSync(owner, 'col_abort')
    await until(
      async () =>
        (await noStallEngine.sourceStatuses(owner)).find((s) => s.id === 'col_abort')?.progress?.records ?? 0,
      (records) => records > 0,
    )
    const stopped = await noStallEngine.stopSync(owner, 'col_abort')
    expect(stopped).toMatchObject({ status: 'stopped', records: 1 })

    await workspaceOf(noStallEngine).saveSource({
      id: 'col_hungry',
      name: 'col_hungry',
      connector: 'test_columnar',
      config: { mode: 'hungry' },
    })
    const oom = await noStallEngine.sync(owner, 'col_hungry')
    expect(oom.status).toBe('failed')
    expect(oom.error).toStartWith('items failed: The connector used more than 256 MB of memory')
  })
})
