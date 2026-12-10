import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { defineConnector } from '@etlo/connector-sdk'
import { builtInConnectors } from '@etlo/connectors'
import type { LaunchTarget } from '../connector-side/session-start.ts'
import type { ConnectorLauncher, ConnectorSession } from './launcher.ts'
import type { Engine } from '../engine.ts'
import { cleanup, InProcessLauncher, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  const items = [1, 2, 3].map((id) => ({ id, colour: 'red' }))
  api = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json({ items }) })
})
afterAll(() => api.stop(true))

afterEach(cleanup)

const flaky = defineConnector({
  id: 'flaky',
  name: 'Flaky',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'fail', label: 'Fail', type: 'string' }],
  async check(ctx) {
    if (ctx.config.fail) throw new Error('the API refused the settings')
  },
  discover: async () => [
    { name: 'items', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'BIGINT' } },
  ],
  async *read(ctx) {
    if (ctx.config.fail) throw new Error('connection reset')
    yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
  },
})

const keyedSpec = {
  id: 'keyed',
  name: 'Keyed',
  description: 'test',
  hosts: ['api.example.com'],
  baseUrl: 'https://api.example.com',
  config: [{ key: 'token', label: 'API token', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  streams: [
    {
      name: 'items',
      path: '/items',
      records: 'items',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  ],
}

const openSpec = () => ({
  id: 'open_items',
  name: 'Open items',
  description: 'test',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  streams: [
    {
      name: 'items',
      path: '/items',
      records: 'items',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  ],
})

interface SessionRecord {
  target: LaunchTarget
  closed: boolean
}

function recordingLauncher() {
  const inner = new InProcessLauncher([flaky])
  const sessions: SessionRecord[] = []
  const launcher: ConnectorLauncher = {
    async open(target, start) {
      const session = await inner.open(target, start)
      const record: SessionRecord = { target, closed: false }
      sessions.push(record)
      const recorded: ConnectorSession = {
        check: (callCtx) => session.check(callCtx),
        test: (callCtx) => session.test(callCtx),
        discover: (callCtx) => session.discover(callCtx, { landed: [] }),
        read: (callCtx, request) => session.read(callCtx, request),
        readSource: (callCtx, request) => session.readSource(callCtx, request),
        options: (callCtx, request) => session.options(callCtx, request),
        account: (callCtx) => session.account(callCtx),
        tables: (callCtx) => session.tables(callCtx),
        readiness: (callCtx, request) => session.readiness(callCtx, request),
        cleanUp: (callCtx, request) => session.cleanUp(callCtx, request),
        plannedRequests: () => session.plannedRequests(),
        peakMemory: () => session.peakMemory(),
        takesCalls: () => session.takesCalls(),
        close: async () => {
          record.closed = true
          await session.close()
        },
      }
      return recorded
    },
    close: () => inner.close(),
  }
  return { launcher, sessions }
}

async function openEngine() {
  const { launcher, sessions } = recordingLauncher()
  const engine = await openTestEngine({ connectors: [flaky], launcher, allowPrivateNetwork: true })
  return { engine, sessions }
}

async function addSource(engine: Engine, id: string, config: Record<string, unknown> = {}) {
  await workspaceOf(engine).saveSource({ id, name: id, connector: 'flaky', config })
}

describe('every connector call runs in a session the launcher opened, closed when it ends', () => {
  test('a sync runs discover and every stream in one session of the built-in, named by its id', async () => {
    const { engine, sessions } = await openEngine()
    await addSource(engine, 'fine')

    const outcome = await engine.sync(owner, 'fine')

    expect(outcome).toMatchObject({ status: 'succeeded', records: 2 })
    expect(sessions).toEqual([{ target: { kind: 'builtin', id: 'flaky' }, closed: true }])
  })

  test("a sync that fails still closes its session, and the run's error is the connector's", async () => {
    const { engine, sessions } = await openEngine()
    await addSource(engine, 'broken', { fail: 'yes' })

    const outcome = await engine.sync(owner, 'broken')

    expect(outcome).toMatchObject({ status: 'failed', error: expect.stringContaining('connection reset') })
    expect(sessions).toEqual([{ target: { kind: 'builtin', id: 'flaky' }, closed: true }])
  })

  test("a source's check runs in a session that is closed whether or not the check passes", async () => {
    const { engine, sessions } = await openEngine()

    const refused = engine.createSource(owner, {
      name: 'Refused',
      connector: 'flaky',
      config: { fail: 'yes' },
    })
    await expect(refused).rejects.toThrow('the API refused the settings')
    expect(sessions).toEqual([{ target: { kind: 'builtin', id: 'flaky' }, closed: true }])

    await engine.createSource(owner, { name: 'Accepted', connector: 'flaky', config: {} })
    expect(sessions[1]).toEqual({ target: { kind: 'builtin', id: 'flaky' }, closed: true })
  })

  test('a test run of a built-in reads through one session, closed once the result is in', async () => {
    const { engine, sessions } = await openEngine()

    const outcome = await engine.testConnector(owner, 'flaky')

    expect(outcome).toMatchObject({ status: 'tested', result: { ok: true } })
    expect(sessions).toEqual([{ target: { kind: 'builtin', id: 'flaky' }, closed: true }])
  })

  test("a sync of a declarative connector's source runs in one session started from its spec", async () => {
    const { engine, sessions } = await openEngine()
    await engine.saveConnector(owner, openSpec())
    await workspaceOf(engine).saveSource({ id: 'open', name: 'Open', connector: 'open_items', config: {} })

    const outcome = await engine.sync(owner, 'open')

    expect(outcome).toMatchObject({ status: 'succeeded', records: 3 })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      target: { kind: 'declarative', spec: { id: 'open_items' } },
      closed: true,
    })
  })

  test("a declarative connector's session starts from its spec, and plans a test's requests while settings are missing", async () => {
    const { engine, sessions } = await openEngine()
    await engine.saveConnector(owner, keyedSpec)

    const outcome = await engine.testConnector(owner, 'keyed')

    expect(outcome).toMatchObject({
      status: 'needs_settings',
      plannedRequests: [{ stream: 'items', method: 'GET', url: 'https://api.example.com/items' }],
    })
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      target: { kind: 'declarative', spec: { id: 'keyed' } },
      closed: true,
    })
  })
})

const regionsSpec = () => ({
  id: 'regions',
  name: 'Regions',
  description: 'test',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'regions', label: 'Regions', type: 'list', required: true }],
  streams: [
    {
      name: 'items',
      path: '/regions/{{ partition.region }}/items',
      partition: { type: 'list', name: 'region', config: 'regions' },
      records: 'items',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  ],
})

const TIMINGS = new Set(['startedAt', 'testedAt', 'seconds', 'atMs', 'ms', 'requestMs', 'waitMs'])

function withoutTimings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTimings)
  if (typeof value !== 'object' || value === null) return value
  const entries = Object.entries(value)
    .filter(([key]) => key !== 'throughput')
    .map(([key, inner]) => [key, TIMINGS.has(key) ? 0 : withoutTimings(inner)])
  return Object.fromEntries(entries)
}

async function isolatedAndLocal<T>(work: (engine: Engine) => Promise<T>) {
  const isolatedEngine = await openTestEngine({ allowPrivateNetwork: true, subprocess: true })
  const localEngine = await openTestEngine({
    allowPrivateNetwork: true,
    launcher: new InProcessLauncher(builtInConnectors),
  })
  const isolated = await work(isolatedEngine)
  const local = await work(localEngine)
  return { isolated: withoutTimings(isolated), local: withoutTimings(local) }
}

describe('a connector in a process of its own reports what it reports in the engine', () => {
  test('a test run: inspected records, unmapped fields, partitions and requests', async () => {
    const { isolated, local } = await isolatedAndLocal(async (engine) => {
      await engine.saveConnector(owner, regionsSpec())
      await engine.saveConnectorTestSettings(owner, 'regions', { config: { regions: ['eu', 'us'] } })
      return engine.testConnector(owner, 'regions')
    })

    expect(isolated).toEqual(local)
    expect(isolated).toMatchObject({
      status: 'tested',
      result: {
        ok: true,
        streams: [
          {
            stream: 'items',
            records: 6,
            partitions: { read: [{ region: 'eu' }, { region: 'us' }], total: 2 },
            unmappedFields: ['colour'],
          },
        ],
        requests: [
          { method: 'GET', url: `http://127.0.0.1:${api.port}/regions/eu/items`, status: 200 },
          { method: 'GET', url: `http://127.0.0.1:${api.port}/regions/us/items`, status: 200 },
        ],
      },
    })
  })

  test('the requests a test would send while settings are missing', async () => {
    const { isolated, local } = await isolatedAndLocal(async (engine) => {
      await engine.saveConnector(owner, keyedSpec)
      return engine.testConnector(owner, 'keyed')
    })

    expect(isolated).toEqual(local)
    expect(isolated).toMatchObject({
      status: 'needs_settings',
      plannedRequests: [{ stream: 'items', method: 'GET', url: 'https://api.example.com/items' }],
    })
  })

  test("a sync's trace: requests, partitions and unknown fields", async () => {
    const { isolated, local } = await isolatedAndLocal(async (engine) => {
      await engine.saveConnector(owner, regionsSpec())
      await workspaceOf(engine).saveSource({
        id: 'regions',
        name: 'Regions',
        connector: 'regions',
        config: { regions: ['eu', 'us'] },
      })
      const outcome = await engine.sync(owner, 'regions')
      const trace = await engine.syncTrace(owner, 'regions')
      const streams = trace?.streams.map((stream) => ({
        ...stream,
        partitions: stream.partitions.toSorted((a, b) => a.partition.localeCompare(b.partition)),
      }))
      return { outcome, trace: { ...trace, streams } }
    })

    expect(isolated).toEqual(local)
    expect(isolated).toMatchObject({
      outcome: { status: 'succeeded', records: 6 },
      trace: {
        streams: [
          {
            stream: 'items',
            requests: 2,
            partitions: [{ partition: 'region=eu' }, { partition: 'region=us' }],
            unknownFields: ['colour'],
          },
        ],
      },
    })
  })
})
