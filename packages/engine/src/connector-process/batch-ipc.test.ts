import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  CommittedStates,
  isRawJson,
  rawJsonText,
  type CallContext,
  type ReadMessage,
  type SourceReadMessage,
  type StreamScripts,
} from '@etlo/connector-sdk'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import { ConnectorProcess } from '../connector-side/connector-process.ts'
import type { FromConnector } from '../connector-side/protocol.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { connectors } from '../testing/connectors.ts'
import { InProcessLauncher, testConnectorEntry } from '../testing/harness.ts'
import { SubprocessLauncher } from './subprocess-launcher.ts'

let api: ReturnType<typeof Bun.serve>

const DECLARATIVE_PAYLOAD =
  '{"items":[' +
  '{"id":9007199254740993,"name":"héllo\\n\\"world\\"","amount":12.75,"active":true,"at":"2026-03-01T10:20:30.123456Z","day":"2026-03-01","meta":{"big":12345678901234567890,"empty":null,"flags":[true,false,0]}},' +
  '{"id":2,"name":null,"amount":"not-a-number","active":false,"at":null,"day":null,"meta":null}' +
  ']}'

beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      return new Response(DECLARATIVE_PAYLOAD, { headers: { 'content-type': 'application/json' } })
    },
  })
})

afterAll(() => api.stop(true))

const inProcess = new InProcessLauncher(connectors)
const subprocess = new SubprocessLauncher({ testEntry: testConnectorEntry })

function start(): SessionStart {
  return {
    config: {},
    secrets: {},
    hosts: [{ host: '127.0.0.1', kind: 'fixed' }],
    hostKeys: {},
    guard: { allowPrivateNetwork: true, networkAccess: 'private' },
    fileAccess: 'process',
    limits: {},
  }
}

function context(): CallContext {
  return {
    secrets: {},
    signal: new AbortController().signal,
    log: () => {},
    debug: () => {},
  }
}

function declarativeTarget(scripts: StreamScripts = {}): LaunchTarget {
  const hasScript = Object.keys(scripts).length > 0
  const parsed = parseConnectorSpec(
    {
      id: 'ipc_values',
      name: 'IPC Values',
      version: '1.0.0',
      description: 'test',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${api.port}`,
      streams: [
        {
          name: 'items',
          ...(hasScript ? { script: 'items.js' } : { path: '/items' }),
          records: 'items',
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              name: { type: ['null', 'string'] },
              amount: { type: ['null', 'number'] },
              active: { type: ['null', 'boolean'] },
              at: { type: ['null', 'string'], format: 'date-time' },
              day: { type: ['null', 'string'], format: 'date' },
              meta: { type: ['null', 'object'] },
            },
          },
        },
      ],
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return { kind: 'declarative', spec: parsed.spec, scripts }
}

async function wireMessagesFor(target: LaunchTarget): Promise<FromConnector[]> {
  const sent: FromConnector[] = []
  let done: (() => void) | undefined
  const finished = new Promise<void>((resolve) => {
    done = resolve
  })
  const processSide = new ConnectorProcess(
    connectors,
    (message) => {
      sent.push(message)
      if (message.type === 'batch' || message.type === 'batchJson') {
        processSide.receive({ type: 'ack', call: message.call })
      }
      if (message.type === 'done' || message.type === 'failed') done?.()
    },
    () => {},
  )
  processSide.receive({ type: 'start', target, start: start() })
  let discovered: unknown
  const discoverDone = new Promise<void>((resolve) => {
    const original = done
    done = () => {
      discovered = (sent.at(-1) as { result?: unknown }).result
      done = original
      resolve()
    }
  })
  processSide.receive({
    type: 'call',
    call: 1,
    context: { number: 1 },
    method: 'discover',
    request: { landed: [] },
  })
  await discoverDone
  const [stream] = discovered as [Parameters<typeof processSide.receive>[0] extends never ? never : any]
  processSide.receive({
    type: 'call',
    call: 2,
    context: { number: 1 },
    method: 'read',
    request: { stream, state: undefined },
  })
  await finished
  return sent
}

function assertRichRecord(record: Record<string, unknown>) {
  expect(record.id).toBe(1)
  expect(record.big).toBe(9007199254740993n)
  expect(record.negBig).toBe(-9223372036854775808n)
  expect(record.when).toBeInstanceOf(Date)
  expect((record.when as Date).toISOString()).toBe('2026-03-01T10:20:30.456Z')
  expect(record.bytes).toBeInstanceOf(Uint8Array)
  expect([...(record.bytes as Uint8Array)]).toEqual([0, 1, 127, 255])
  expect(record.buffer).toBeInstanceOf(ArrayBuffer)
  expect([...new Uint8Array(record.buffer as ArrayBuffer)]).toEqual([10, 20, 30])
  expect(isRawJson(record.raw)).toBe(true)
  expect(rawJsonText(record.raw as never)).toBe(
    '{"big":9007199254740993,"dec":0.1000000000000000055511151231257827}',
  )
  const nested = record.nested as { present: string; missing: unknown; list: unknown[] }
  expect('missing' in nested).toBe(true)
  expect(nested.missing).toBeUndefined()
  expect(nested.list[1]).toBeUndefined()
  expect(Number.isNaN(record.notANumber)).toBe(true)
  expect(record.infinite).toBe(Number.POSITIVE_INFINITY)
  expect(record.plain).toEqual({ text: 'héllo\n"world"', flag: true, empty: null, count: 42.5 })
}

describe('record batch IPC encoding', () => {
  test('declarative streams send record batches as JSON text; built-ins and stream scripts stay on structured clone', async () => {
    const declarative = await wireMessagesFor(declarativeTarget())
    expect(declarative.some((message) => message.type === 'batchJson')).toBe(true)
    expect(
      declarative.some((message) => message.type === 'batch' && message.message.type === 'records'),
    ).toBe(false)

    const builtin = await wireMessagesFor({ kind: 'builtin', id: 'test_values' })
    expect(builtin.some((message) => message.type === 'batchJson')).toBe(false)
    expect(builtin.some((message) => message.type === 'batch' && message.message.type === 'records')).toBe(
      true,
    )

    const scripted = await wireMessagesFor(
      declarativeTarget({
        'items.js': `export default async function* () { yield { items: [{ id: 1, meta: new Date('2026-03-01T00:00:00Z') }] } }`,
      }),
    )
    expect(scripted.some((message) => message.type === 'batchJson')).toBe(false)
    expect(scripted.some((message) => message.type === 'batch' && message.message.type === 'records')).toBe(
      true,
    )
  })

  test('declarative stream values round-trip identically through a real subprocess', async () => {
    const target = declarativeTarget()
    const readWith = async (launcher: typeof inProcess | typeof subprocess) => {
      const session = await launcher.open(target, start())
      try {
        const ctx = context()
        const [stream] = await session.discover(ctx, { landed: [] })
        const messages: ReadMessage[] = []
        for await (const message of session.read(ctx, { stream: stream!, state: undefined })) {
          messages.push(message)
        }
        return messages
      } finally {
        await session.close()
      }
    }

    const local = await readWith(inProcess)
    const isolated = await readWith(subprocess)

    expect(isolated).toEqual(local)
    const records = (isolated[0] as { type: 'records'; records: Record<string, unknown>[] }).records
    expect(records[0]!.id).toBe('9007199254740993')
    expect((records[0]!.meta as { big: unknown }).big).toBe('12345678901234567890')
  })

  test('built-in connector rich values (RawJson, bigint, Date, Uint8Array, ArrayBuffer, undefined, NaN) round-trip identically through a real subprocess', async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_values' }
    const session = await subprocess.open(target, start())
    const committed = new CommittedStates()
    try {
      const ctx = context()
      const streams = await session.discover(ctx, { landed: [] })
      const readMessages: ReadMessage[] = []
      for await (const message of session.read(ctx, { stream: streams[0]!, state: undefined })) {
        readMessages.push(message)
      }
      const sourceMessages: SourceReadMessage[] = []
      for await (const message of session.readSource(ctx, {
        streams,
        state: undefined,
        committed,
        approval: { status: 'not-approved' },
        missedChanges: [],
      })) {
        sourceMessages.push(message)
      }

      const readRecord = (readMessages[0] as { type: 'records'; records: Record<string, unknown>[] })
        .records[0]!
      const sourceRecord = (sourceMessages[0] as { type: 'records'; records: Record<string, unknown>[] })
        .records[0]!
      assertRichRecord(readRecord)
      assertRichRecord(sourceRecord)
    } finally {
      committed.end()
      await session.close()
    }
  })

  test('declarative stream with a stream script preserves non-JSON JS values through a real subprocess', async () => {
    const target = declarativeTarget({
      'items.js': `export default async function* () {
        yield { items: [{ id: 1, meta: { when: new Date('2026-03-01T10:20:30.456Z'), big: 9007199254740993n, bytes: new Uint8Array([7, 8]), missing: undefined } }] }
      }`,
    })
    const session = await subprocess.open(target, start())
    try {
      const ctx = context()
      const [stream] = await session.discover(ctx, { landed: [] })
      const messages: ReadMessage[] = []
      for await (const message of session.read(ctx, { stream: stream!, state: undefined })) {
        messages.push(message)
      }
      const record = (messages[0] as { type: 'records'; records: Record<string, unknown>[] }).records[0]!
      const meta = record.meta as { when: unknown; big: unknown; bytes: unknown; missing: unknown }
      expect(meta.when).toBeInstanceOf(Date)
      expect((meta.when as Date).toISOString()).toBe('2026-03-01T10:20:30.456Z')
      expect(meta.big).toBe(9007199254740993n)
      expect(meta.bytes).toBeInstanceOf(Uint8Array)
      expect([...(meta.bytes as Uint8Array)]).toEqual([7, 8])
      expect('missing' in meta).toBe(true)
      expect(meta.missing).toBeUndefined()
    } finally {
      await session.close()
    }
  })

  test('declarative schema evolution messages round-trip in order before records through a real subprocess', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, score: 10 }],
      '2': [{ id: 2, score: 'N/A', tag: 'vip' }],
    }
    const evolvingApi = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const page = new URL(request.url).searchParams.get('page') ?? '1'
        return Response.json(pages[page] ?? [])
      },
    })
    try {
      const parsed = parseConnectorSpec({
        id: 'ipc_evolve',
        name: 'IPC Evolve',
        version: '1.0.0',
        description: 'test',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${evolvingApi.port}`,
        streams: [
          {
            name: 'items',
            path: '/items',
            primaryKey: ['id'],
            pagination: { type: 'page', param: 'page' },
            schemaDrift: 'evolve',
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
      const target: LaunchTarget = { kind: 'declarative', spec: parsed.spec, scripts: {} }
      const readWith = async (launcher: typeof inProcess | typeof subprocess) => {
        const session = await launcher.open(target, start())
        try {
          const ctx = context()
          const [stream] = await session.discover(ctx, { landed: [] })
          const messages: ReadMessage[] = []
          for await (const message of session.read(ctx, { stream: stream!, state: undefined })) {
            messages.push(message)
          }
          return messages
        } finally {
          await session.close()
        }
      }

      const local = await readWith(inProcess)
      const isolated = await readWith(subprocess)
      expect(isolated).toEqual(local)
      expect(isolated).toEqual([
        { type: 'schema', addColumns: { score: 'BIGINT' }, columnSources: { score: 'score' } },
        { type: 'records', records: [{ id: 1, score: 10 }] },
        {
          type: 'schema',
          addColumns: { tag: 'VARCHAR' },
          widenColumns: { score: 'VARCHAR' },
          columnSources: { tag: 'tag' },
        },
        { type: 'records', records: [{ id: 2, score: 'N/A', tag: 'vip' }] },
        { type: 'records', records: [] },
      ])
    } finally {
      await evolvingApi.stop(true)
    }
  })
})
