import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  defineConnector,
  ParentFailed,
  type ConnectorContext,
  type ReadMessage,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { DuckDBDestination } from './duckdb-destination.ts'
import type { Engine, EngineOptions } from '../engine.ts'
import { LocalRunner } from './local-runner.ts'
import { planStreams } from './plan.ts'
import type { RunEnding, RunEvents, RunHandle, RunProgress, StreamEnded } from './runner.ts'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  hangUntilStopped,
  inProcess,
  InProcessLauncher,
  onceForAllTests,
  openTestEngine,
  owner,
  silentLogger,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { resetWarehouseAndMeta } from '../testing/sync-reset.ts'
import type { EngineEvent, SourceDef } from '../shared/types.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ ...inProcess([testConnector]) }))

async function openEngine(options: Partial<EngineOptions> = {}) {
  if (Object.keys(options).length > 0) return openTestEngine({ ...inProcess([testConnector]), ...options })
  const engine = await sharedEngine()
  await resetWarehouseAndMeta(engine, ['test'])
  return engine
}

const rows = <T = Record<string, unknown>>(engine: Engine, sql: string) => duckdbOf(engine).rows<T>(sql)

let read: (state: unknown, stream: StreamSchema, ctx: ConnectorContext) => AsyncGenerator<ReadMessage>
let streams: StreamSchema[]

const testConnector = defineConnector({
  id: 'test',
  name: 'Test',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => streams,
  read: (ctx, { stream, state }) => read(state, stream, ctx),
})

const stream = (overrides: Partial<StreamSchema> = {}): StreamSchema => ({
  name: 'items',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: { id: 'BIGINT', value: 'VARCHAR' },
  ...overrides,
})

async function addSource(engine: Engine, extra: Partial<SourceDef> = {}) {
  await workspaceOf(engine).saveSource({ id: 'test', name: 'Test', connector: 'test', config: {}, ...extra })
}

describe('a stream that fails', () => {
  const three = () => ['first', 'second', 'third'].map((name) => stream({ name }))

  test("doesn't stop the streams after it, and the run ends partial, naming it", async () => {
    streams = three()
    read = async function* (_state, { name }) {
      yield { type: 'records', records: [{ id: 1, value: name }] }
      if (name === 'second') throw new Error('connection reset')
    }
    const engine = await openEngine()
    await addSource(engine)

    expect(await engine.sync(owner, 'test')).toMatchObject({
      status: 'partial',
      error: 'second failed: connection reset',
      records: 3,
    })
    expect(await rows(engine, `select value from test.third`)).toEqual([{ value: 'third' }])
    const status = (await engine.sourceStatuses(owner)).find((source) => source.id === 'test')
    expect(status!.lastRun).toMatchObject({
      status: 'partial',
      error: 'second failed: connection reset',
      records: 3,
    })
    expect(status!.lastRun!.streams).toEqual([
      { stream: 'first', status: 'succeeded', records: 1, pages: 1, seconds: expect.any(Number) },
      {
        stream: 'second',
        status: 'failed',
        error: 'connection reset',
        records: 1,
        pages: 1,
        seconds: expect.any(Number),
      },
      { stream: 'third', status: 'succeeded', records: 1, pages: 1, seconds: expect.any(Number) },
    ])
  })

  test('because the connector says it is unavailable fails alone with that reason, unread, and keeps its table', async () => {
    streams = three()
    const readStreams: string[] = []
    read = async function* (_state, { name }) {
      readStreams.push(name)
      yield { type: 'records', records: [{ id: 1, value: name }] }
    }
    const engine = await openEngine()
    await addSource(engine, { streams: { second: { mode: 'merge' } } })
    await engine.sync(owner, 'test')

    const gone = 'Postgres has no table second'
    streams = three().map((each) =>
      each.name === 'second' ? { ...each, columns: {}, primaryKey: [], unavailable: gone } : each,
    )
    readStreams.length = 0
    expect(await engine.sync(owner, 'test')).toMatchObject({
      status: 'partial',
      error: `second failed: ${gone}`,
      records: 2,
    })
    expect(readStreams).toEqual(['first', 'third'])
    expect(await rows(engine, `select value from test.second`)).toEqual([{ value: 'second' }])
    const [run] = await engine.syncHistory(owner, 'test', 1)
    expect(run!.streams!.map(({ stream, status }) => `${stream} ${status}`)).toEqual([
      'first succeeded',
      'second failed',
      'third succeeded',
    ])
  })

  test('because it lost the primary key its set merge mode needs fails alone, saying what to change, and keeps its table', async () => {
    streams = three()
    const readStreams: string[] = []
    read = async function* (_state, { name }) {
      readStreams.push(name)
      yield { type: 'records', records: [{ id: 1, value: name }] }
    }
    const engine = await openEngine()
    await addSource(engine, { streams: { second: { mode: 'merge' } } })
    await engine.sync(owner, 'test')

    streams = three().map((each) => (each.name === 'second' ? { ...each, primaryKey: [] } : each))
    readStreams.length = 0
    const outcome = await engine.sync(owner, 'test')
    expect(outcome).toMatchObject({ status: 'partial', records: 2 })
    expect(outcome.error).toBe(
      'second failed: second has no primary key, and merge needs one. Set streams.second.mode in ' +
        'sources/test.json to overwrite, or remove it, which reads the table whole on every sync.',
    )
    expect(readStreams).toEqual(['first', 'third'])
    expect(await rows(engine, `select value from test.second`)).toEqual([{ value: 'second' }])
  })

  test('switched to another mode, keeps its old table and checkpoint while the streams after it sync', async () => {
    streams = [stream({ name: 'first', syncMode: 'incremental' }), stream({ name: 'second' })]
    read = async function* (_state, { name }) {
      yield { type: 'records', records: [{ id: 1, value: `${name} old` }] }
      yield { type: 'checkpoint', state: { cursor: 1 } }
    }
    const engine = await openEngine()
    await addSource(engine)
    await engine.sync(owner, 'test')

    await addSource(engine, { streams: { first: { mode: 'append' } } })
    read = async function* (_state, { name }) {
      yield { type: 'records', records: [{ id: 2, value: `${name} new` }] }
      yield { type: 'checkpoint', state: { cursor: 2 } }
      if (name === 'first') throw new Error('connection reset')
    }
    expect(await engine.sync(owner, 'test')).toMatchObject({
      status: 'partial',
      error: 'first failed: connection reset',
    })
    expect(await rows(engine, `select id::int as id, value from test.first`)).toEqual([
      { id: 1, value: 'first old' },
    ])
    expect(await rows(engine, `select state from _sync.stream_state where stream = 'first'`)).toEqual([
      { state: '{"cursor":1}' },
    ])
    expect(await rows(engine, `select value from test.second where not _deleted`)).toEqual([
      { value: 'second new' },
    ])
  })

  test("names a skipped stream's parent, with the parent's error when the run didn't sync it as a stream", async () => {
    streams = [stream({ name: 'first' }), stream({ name: 'second' })]
    read = async function* (_state, { name }) {
      if (name === 'second') {
        throw new ParentFailed(
          'second',
          'hidden_parent',
          new Error('streams.hidden_parent: HTTP 404 from /x'),
        )
      }
      yield { type: 'records', records: [{ id: 1, value: name }] }
    }
    const engine = await openEngine()
    await addSource(engine)

    expect(await engine.sync(owner, 'test')).toMatchObject({
      status: 'partial',
      error: 'second skipped (its parent hidden_parent failed: HTTP 404 from /x)',
    })
  })

  test('fails the run when no stream synced, with what each read and every error named', async () => {
    streams = three()
    read = async function* (_state, { name }) {
      yield { type: 'records', records: [{ id: 1, value: name }] }
      throw new Error(`${name} broke`)
    }
    const engine = await openEngine()
    await addSource(engine)

    expect(await engine.sync(owner, 'test')).toMatchObject({
      status: 'failed',
      error: 'first failed: first broke; second failed: second broke; third failed: third broke',
      records: 3,
    })
  })
})

describe('checkpoints in DuckDB', () => {
  test('forget drops every checkpoint of one source and no other', async () => {
    const engine = await openEngine()
    const { state } = new DuckDBDestination(duckdbOf(engine))
    await state.put('crm', 'deals', { page: 2 })
    await state.put('crm', 'contacts', { page: 1 })
    await state.put('billing', 'invoices', { page: 7 })

    await state.forget('crm')

    expect(await rows(engine, `select source_id, stream from _sync.stream_state`)).toEqual([
      { source_id: 'billing', stream: 'invoices' },
    ])
    expect(await state.get('crm', 'deals')).toBeUndefined()
    expect(await state.get('billing', 'invoices')).toEqual({ page: 7 })
  })
})

describe('sync modes', () => {
  function changing() {
    let round = 0
    return async function* () {
      round++
      yield {
        type: 'records' as const,
        records: [
          { id: 1, value: `v${round}` },
          { id: 2, value: 'same' },
        ],
      }
      yield { type: 'checkpoint' as const, state: { round } }
    }
  }

  async function syncTwice(mode: string, schema: StreamSchema) {
    streams = [schema]
    read = changing()
    const engine = await openEngine()
    await addSource(engine, { streams: { items: { mode: mode as never } } })
    const first = await engine.sync(owner, 'test')
    const second = await engine.sync(owner, 'test')
    expect([first.status, second.status, first.error ?? second.error]).toEqual([
      'succeeded',
      'succeeded',
      undefined,
    ])
    return { engine, first, second }
  }

  test('overwrite replaces the table', async () => {
    const { engine } = await syncTwice('overwrite', stream())
    expect(await rows(engine, `select id::int as id, value from test.items order by id`)).toEqual([
      { id: 1, value: 'v2' },
      { id: 2, value: 'same' },
    ])
  })

  test('merge upserts by key and keeps the cursor', async () => {
    const { engine } = await syncTwice('merge', stream({ syncMode: 'incremental' }))
    expect(await rows(engine, `select id::int as id, value from test.items order by id`)).toEqual([
      { id: 1, value: 'v2' },
      { id: 2, value: 'same' },
    ])
    expect(await rows(engine, `select state from _sync.stream_state`)).toEqual([{ state: '{"round":2}' }])
  })

  test('append inserts every record it does not hold yet', async () => {
    const { engine } = await syncTwice('append', stream({ syncMode: 'incremental', cursorField: 'id' }))
    expect(await rows(engine, `select id::int as id, value from test.items order by value, id`)).toEqual([
      { id: 2, value: 'same' },
      { id: 1, value: 'v1' },
      { id: 1, value: 'v2' },
    ])
  })

  test('append_history on a snapshot stream keeps what each full read changed, and a current view', async () => {
    const { engine, second } = await syncTwice('append_history', stream())
    const history = await rows<{ id: number; value: string; synced: boolean }>(
      engine,
      `select id::int as id, value, _synced_at is not null as synced from test.items order by _synced_at, id`,
    )
    expect(history).toEqual([
      { id: 1, value: 'v1', synced: true },
      { id: 2, value: 'same', synced: true },
      { id: 1, value: 'v2', synced: true },
    ])
    expect(await rows(engine, `select id::int as id, value from test.items__current order by id`)).toEqual([
      { id: 1, value: 'v2' },
      { id: 2, value: 'same' },
    ])
    expect(second.changedTables).toEqual(['test.items', 'test.items__current'])
  })

  test.each([
    ['merge', 'the last version of each key', ['1:c2', '2:b']],
    ['append', 'every record the table does not hold yet', ['1:a1', '1:a2', '1:c1', '1:c2', '2:b']],
    [
      'append_history',
      'one version per key and commit, the last seen, and none for a row read again unchanged',
      ['1:c1', '1:c2', '2:b'],
    ],
  ] as const)('%s with a key read twice in one read keeps %s', async (mode, _keeps, expected) => {
    const cursored = { cursorField: 'id' }
    streams = [stream({ syncMode: 'incremental', ...(mode === 'append' ? cursored : {}) })]
    let round = 0
    read = async function* () {
      round++
      yield {
        type: 'records',
        records: [
          { id: 1, value: `a${round}` },
          { id: 2, value: 'b' },
          { id: 1, value: `c${round}` },
        ],
      }
    }
    const engine = await openEngine()
    await addSource(engine, { streams: { items: { mode } } })
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    expect((await engine.sync(owner, 'test')).status).toBe('succeeded')
    const landed = await rows<{ row: string }>(
      engine,
      `select id::varchar || ':' || value as row from test.items order by row`,
    )
    expect(landed.map(({ row }) => row)).toEqual([...expected])
  })

  test('streams can be switched off', async () => {
    streams = [stream(), stream({ name: 'other' })]
    read = changing()
    const engine = await openEngine()
    await addSource(engine, { streams: { other: { enabled: false } } })
    expect((await engine.sync(owner, 'test')).changedTables).toEqual(['test.items'])
  })

  test('a stream switched off and on again is resynced with its source, though the last run did not read it', async () => {
    streams = [stream(), stream({ name: 'other' })]
    read = changing()
    const engine = await openEngine()
    await addSource(engine)
    await engine.sync(owner, 'test')
    await addSource(engine, { streams: { other: { enabled: false } } })
    await engine.sync(owner, 'test')
    await addSource(engine)

    const ofTheSource = await engine.resync(owner, 'test', 'the source')
    await engine.sync(owner, 'test')
    await addSource(engine, { streams: { other: { enabled: false } } })
    await engine.sync(owner, 'test')
    await addSource(engine)
    const ofTheStream = await engine.resync(owner, 'test', { stream: 'other' })
    await engine.sync(owner, 'test')

    expect(ofTheSource.streams.toSorted()).toEqual(['items', 'other'])
    expect(ofTheStream.streams).toEqual(['other'])
  })
})

describe('typed loading', () => {
  test('values round-trip through the appender, and bad ones land in _sync_errors', async () => {
    streams = [
      stream({
        columns: {
          id: 'BIGINT',
          price: 'DOUBLE',
          paid: 'BOOLEAN',
          at: 'TIMESTAMP',
          on: 'DATE',
          meta: 'JSON',
          note: 'VARCHAR',
        },
      }),
    ]
    read = async function* () {
      yield {
        type: 'records',
        records: [
          {
            id: '9007199254740993',
            price: 12.5,
            paid: true,
            at: '2026-03-01T10:00:00.123456+02:00',
            on: '2026-03-01',
            meta: { tags: ['a', 'b'], n: 1 },
            note: `it's "quoted"\nnewline`,
          },
          { id: 2, price: 'cheap', paid: 'maybe', at: 'yesterday', on: '2026-13-01', meta: null, note: null },
        ],
      }
    }
    const engine = await openEngine()
    await addSource(engine)
    const outcome = await engine.sync(owner, 'test')
    expect(outcome).toMatchObject({ status: 'succeeded', records: 2, errorRows: 1 })
    expect(
      await rows(
        engine,
        `select id::varchar as id, price, paid, "at"::varchar as "at", "on"::varchar as "on", meta->>'$.tags[1]' as tag,
                note, _sync_errors::varchar as errors
         from test.items order by id desc`,
      ),
    ).toEqual([
      {
        id: '9007199254740993',
        price: 12.5,
        paid: true,
        at: '2026-03-01 08:00:00.123456',
        on: '2026-03-01',
        tag: 'b',
        note: 'it\'s "quoted"\nnewline',
        errors: null,
      },
      {
        id: '2',
        price: null,
        paid: null,
        at: null,
        on: null,
        tag: null,
        note: null,
        errors: expect.any(String),
      },
    ])
    const [bad] = await rows<{ errors: string }>(
      engine,
      `select _sync_errors::varchar as errors from test.items where id = 2`,
    )
    expect(JSON.parse(bad!.errors).map((e: { column: string }) => e.column)).toEqual([
      'price',
      'paid',
      'at',
      'on',
    ])
  })

  const BAD_AMOUNT_PAST_TYPE_INFERENCE = '30000,lots,2026-01-01T00:00:00Z'

  test('a large CSV streams through in bounded batches, a bad value past type inference stored as NULL with an error', async () => {
    const engine = await openTestEngine()
    const path = join(workspaceOf(engine).root, 'big.csv')
    const lines = ['id,amount,when']
    for (let i = 0; i < 30_000; i++) lines.push(`${i},${i % 100}.5,2026-01-01T00:00:00Z`)
    lines.push(BAD_AMOUNT_PAST_TYPE_INFERENCE)
    await writeFile(path, `${lines.join('\n')}\n`)
    await workspaceOf(engine).saveSource({
      id: 'files',
      name: 'Files',
      connector: 'csv',
      config: { path, primaryKey: 'id' },
    })
    const outcome = await engine.sync(owner, 'files')
    expect(outcome).toMatchObject({ status: 'succeeded', records: 30_001, errorRows: 1 })
    expect(
      await rows(engine, `select count(*)::int as n, count(amount)::int as amounts from files.big`),
    ).toEqual([{ n: 30_001, amounts: 30_000 }])
  })
})

describe('a commit that lands while a stream is read', () => {
  test('reaches models and listeners before the stream ends, and the run names the table once', async () => {
    streams = [stream()]
    const engine = await openEngine({ limits: { catchUpEveryMs: 0 } })
    await addSource(engine, { streams: { items: { mode: 'merge' } } })
    const models = join(workspaceOf(engine).root, 'models')
    await mkdir(models, { recursive: true })
    await writeFile(join(models, 'item_count.sql'), 'select count(*)::int as n from test.items')
    const events: EngineEvent[] = []
    engine.subscribe(owner, (event) => events.push(event))
    const toldOfItems = () =>
      events.some((event) => event.type === 'data-changed' && event.tables.includes('test.items'))
    let countedWhileReading = 0
    read = async function* () {
      const page = Array.from({ length: 100 }, (_, id) => ({ id, value: 'x'.repeat(200_000) }))
      yield { type: 'records', records: page }
      await until(toldOfItems, (told) => told)
      const [counted] = await rows<{ n: number }>(engine, 'select n from models.item_count')
      countedWhileReading = counted!.n
      yield { type: 'records', records: [{ id: 100, value: 'last' }] }
    }

    const outcome = await engine.sync(owner, 'test')
    expect(outcome.status).toBe('succeeded')
    expect(countedWhileReading).toBeGreaterThan(0)
    expect(countedWhileReading).toBeLessThanOrEqual(100)
    expect(await rows(engine, 'select n from models.item_count')).toEqual([{ n: 101 }])
    expect(outcome.changedTables).toEqual(['test.items'])
  })

  test('one that lands while the last catch-up rests is caught up on once the rest is over, though the stream then waits', async () => {
    streams = [stream()]
    const engine = await openEngine({ limits: { catchUpEveryMs: 0 } })
    await addSource(engine, { streams: { items: { mode: 'merge' } } })
    const models = join(workspaceOf(engine).root, 'models')
    await mkdir(models, { recursive: true })
    await writeFile(join(models, 'item_count.sql'), 'select count(*)::int as n from test.items')
    const count = (sql: string) =>
      rows<{ n: number }>(engine, sql).then(
        ([row]) => row!.n,
        () => 0,
      )
    const modelCaughtUp = async () => {
      const landed = await count('select count(*)::int as n from test.items')
      const modelled = await count('select n from models.item_count')
      return landed > 0 && modelled === landed ? landed : 0
    }
    const pageOf = (from: number) =>
      Array.from({ length: 100 }, (_, i) => ({ id: from + i, value: 'x'.repeat(170_000) }))
    const caughtUp: number[] = []
    read = async function* () {
      yield { type: 'records', records: pageOf(0) }
      caughtUp.push(await until(modelCaughtUp, (n) => n > 0))
      yield { type: 'records', records: pageOf(100) }
      caughtUp.push(await until(modelCaughtUp, (n) => n > caughtUp[0]!, 6_000).catch(() => -1))
      yield { type: 'records', records: [{ id: 200, value: 'last' }] }
    }

    const outcome = await engine.sync(owner, 'test')
    expect(outcome.status).toBe('succeeded')
    expect(caughtUp[1]).toBeGreaterThan(caughtUp[0]!)
  }, 15_000)
})

describe('table names across streams', () => {
  const source: SourceDef = { id: 'test', name: 'Test', connector: 'test', config: {} }
  const issue: StreamSchema = {
    name: 'issue',
    primaryKey: ['id'],
    syncMode: 'snapshot',
    columns: { id: 'BIGINT', labels: 'JSON' },
    jsonSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        labels: { type: 'array', singular: 'label', items: { type: 'string' } },
      },
    },
  }
  const issueLabel: StreamSchema = {
    name: 'issue_label',
    primaryKey: ['id'],
    syncMode: 'snapshot',
    columns: { id: 'BIGINT', name: 'VARCHAR' },
  }
  const childNames = (plan: ReturnType<typeof planStreams>) =>
    plan.flatMap(({ layout }) => layout.children.map((child) => child.name))

  test('a child table yields to a stream of its name, and the source still syncs', () => {
    const plan = planStreams(source, [issue, issueLabel])
    expect(plan.map(({ stream }) => stream.name)).toEqual(['issue', 'issue_label'])
    expect(childNames(plan)).toEqual(['issue_labels'])
  })

  test('turning the other stream off renames no child table', () => {
    const off = { ...source, streams: { issue_label: { enabled: false } } }
    expect(childNames(planStreams(off, [issue, issueLabel]))).toEqual(['issue_labels'])
  })

  test('a held-out stream is left out of the plan, and renames no child table', () => {
    const plan = planStreams(source, [issue, issueLabel], new Set(['issue_label']))
    expect(plan.map(({ stream }) => stream.name)).toEqual(['issue'])
    expect(childNames(plan)).toEqual(['issue_labels'])
  })

  test('two streams of one name are refused, naming it', () => {
    expect(() => planStreams(source, [issue, { ...issueLabel, name: 'issue' }])).toThrow(
      'The connector declares two streams named "issue"',
    )
  })
})

describe('a local run', () => {
  type Heard =
    | { event: 'opened' }
    | { event: 'planned'; streams: string[] }
    | { event: 'streamStarted'; stream: string }
    | { event: 'streamEnded'; ended: StreamEnded }
    | { event: 'progress'; progress: RunProgress }
    | { event: 'done' }

  interface RecordedRun {
    heard: Heard[]
    handle: RunHandle
    done: Promise<RunEnding>
    sessionsOpened(): number
  }

  type Answers = Pick<RunEvents, 'streamEnded' | 'tablesCommitted'>

  const answersNothing: Answers = { streamEnded: () => {}, tablesCommitted: async () => {} }

  function startRun(engine: Engine, answers: Partial<Answers> = {}): RecordedRun {
    const { streamEnded, tablesCommitted } = { ...answersNothing, ...answers }
    const launcher = new InProcessLauncher([testConnector])
    const heard: Heard[] = []
    let sessionsOpened = 0
    const runner = new LocalRunner({
      destination: new DuckDBDestination(duckdbOf(engine)),
      async open(_source, signal) {
        sessionsOpened++
        const start = {
          config: {},
          secrets: {},
          hosts: [],
          hostKeys: {},
          guard: { allowPrivateNetwork: false, networkAccess: 'public' as const },
          fileAccess: 'process' as const,
          limits: {},
        }
        const session = await launcher.open({ kind: 'builtin', id: testConnector.id }, start)
        return {
          connector: testConnector,
          session,
          ctx: { ...connectorContext(), signal },
          changeNotes: [],
          readsSource: false,
          approval: { status: 'not-approved' as const },
        }
      },
      log: silentLogger,
    })
    const source: SourceDef = { id: 'test', name: 'Test', connector: 'test', config: {} }
    const handle = runner.start(
      { runId: 'run', source, heldOut: new Set() },
      {
        opened: () => heard.push({ event: 'opened' }),
        planned: (planned) => heard.push({ event: 'planned', streams: planned }),
        streamStarted: (started) => heard.push({ event: 'streamStarted', stream: started }),
        streamEnded: (ended) => {
          heard.push({ event: 'streamEnded', ended })
          streamEnded(ended)
        },
        progress: (progress) => heard.push({ event: 'progress', progress }),
        waiting: () => {},
        note: () => {},
        warned: () => {},
        tablesCommitted,
        commitLanded: () => {},
      },
    )
    const done = handle.done.then((ending) => {
      heard.push({ event: 'done' })
      return ending
    })
    return { heard, handle, done, sessionsOpened: () => sessionsOpened }
  }

  const progressOf = (heard: Heard[]) => heard.flatMap((h) => (h.event === 'progress' ? [h.progress] : []))
  const endingsOf = (heard: Heard[]) =>
    heard.flatMap((h) => (h.event === 'streamEnded' ? [h.ended.stats] : []))

  const onePage = async function* (_state: unknown, { name }: StreamSchema) {
    yield { type: 'records' as const, records: [{ id: 1, value: name }] }
  }

  test('tells of its connector once, before its plan, then ends each stream after starting it, in plan order', async () => {
    streams = ['first', 'second', 'third'].map((name) => stream({ name }))
    read = onePage
    const run = startRun(await openEngine())

    expect(await run.done).toMatchObject({ kind: 'finished' })
    const story = run.heard.flatMap((h) => {
      if (h.event === 'progress') return []
      if (h.event === 'planned') return [`planned ${h.streams.join(', ')}`]
      if (h.event === 'streamStarted') return [`started ${h.stream}`]
      if (h.event === 'streamEnded') return [`ended ${h.ended.stats.stream}`]
      return [h.event]
    })
    expect(story).toEqual([
      'opened',
      'planned first, second, third',
      'started first',
      'ended first',
      'started second',
      'ended second',
      'started third',
      'ended third',
      'done',
    ])
  })

  test('resolves done once every commit has landed and the last event has come', async () => {
    streams = ['first', 'second'].map((name) => stream({ name }))
    read = async function* (_state, { name }) {
      yield { type: 'records', records: [{ id: 1, value: name }] }
      yield { type: 'records', records: [{ id: 2, value: name }] }
    }
    const engine = await openEngine()
    const run = startRun(engine)

    await run.done
    const landed = await rows(
      engine,
      `select (select count(*) from test.first)::int as first, (select count(*) from test.second)::int as second`,
    )
    expect(landed).toEqual([{ first: 2, second: 2 }])
    expect(run.heard.at(-1)).toEqual({ event: 'done' })
  })

  test('reports progress whose counters only grow, across the streams it reads', async () => {
    streams = ['first', 'second'].map((name) => stream({ name, syncMode: 'incremental' }))
    read = async function* (_state, { name }) {
      for (const id of [1, 2, 3]) {
        yield { type: 'records', records: [{ id, value: name }] }
        yield { type: 'checkpoint', state: { id } }
      }
    }
    const run = startRun(await openEngine())

    expect(await run.done).toMatchObject({ kind: 'finished' })
    const progress = progressOf(run.heard)
    const counters = ['records', 'pages', 'commits', 'streamsDone'] as const
    const shrank = progress.filter(
      (now, i) => i > 0 && counters.some((counter) => now[counter] < progress[i - 1]![counter]),
    )
    expect(shrank).toEqual([])
    expect(progress.at(-1)).toMatchObject({ records: 6, pages: 6, commits: 2, streamsDone: 2 })
  })

  test('stopped mid-stream, reports no progress after the stop, though it commits what it read on the way out, so the app keeps showing "Stopping…"', async () => {
    streams = [stream({ syncMode: 'incremental' })]
    read = async function* (_state, _stream, ctx) {
      yield { type: 'records', records: [{ id: 1, value: 'read before the stop' }] }
      yield { type: 'checkpoint', state: { id: 1 } }
      await hangUntilStopped(ctx)
    }
    const engine = await openEngine()
    const run = startRun(engine)
    await until(
      () => progressOf(run.heard).some((progress) => progress.records === 1),
      (read) => read,
    )

    const heardBeforeStop = run.heard.length
    run.handle.stop()
    expect(await run.done).toMatchObject({ kind: 'stopped' })
    expect(progressOf(run.heard.slice(heardBeforeStop))).toEqual([])
    expect(endingsOf(run.heard)).toEqual([
      { stream: 'items', status: 'stopped', records: 1, pages: 1, seconds: expect.any(Number) },
    ])
    expect(await rows(engine, `select state from _sync.stream_state`)).toEqual([{ state: '{"id":1}' }])
  })

  test('asked to fail its stream between two streams, does nothing: the next stream reads in the same session', async () => {
    streams = ['first', 'second'].map((name) => stream({ name }))
    read = onePage
    const run: RecordedRun = startRun(await openEngine(), {
      streamEnded: () => run.handle.failStream('no progress for 10 min'),
    })

    expect(await run.done).toMatchObject({ kind: 'finished' })
    expect(endingsOf(run.heard).map(({ stream, status }) => `${stream} ${status}`)).toEqual([
      'first succeeded',
      'second succeeded',
    ])
    expect(run.sessionsOpened()).toBe(1)
  })

  test('fails a stream read to its end whose committed tables could not be taken in, and goes on to the next', async () => {
    streams = ['first', 'second'].map((name) => stream({ name }))
    read = onePage
    const run = startRun(await openEngine(), {
      tablesCommitted: async (tables) => {
        if (tables.includes('first')) throw new Error('the revision check failed')
      },
    })

    expect(await run.done).toMatchObject({ kind: 'finished' })
    expect(endingsOf(run.heard)).toMatchObject([
      { stream: 'first', status: 'failed', error: 'the revision check failed', records: 1 },
      { stream: 'second', status: 'succeeded' },
    ])
  })

  test('leaves the stream it reads alone when a partition event names a stream that already ended', async () => {
    streams = ['first', 'second'].map((name) => stream({ name }))
    const partition = (on: string, number: number, total: number) =>
      ({ type: 'partition', stream: on, number, total, kind: 'partition' }) as const
    read = async function* (_state, { name }, ctx) {
      if (name === 'second') ctx.trace?.(partition('first', 2, 2))
      yield { type: 'records', records: [{ id: 1, value: name }] }
      if (name === 'second') ctx.trace?.(partition('second', 1, 1))
      yield { type: 'records', records: [{ id: 2, value: name }] }
    }
    const run = startRun(await openEngine())

    expect(await run.done).toMatchObject({ kind: 'finished' })
    const onSecond = progressOf(run.heard).filter((progress) => progress.stream === 'second')
    const partitions = [...new Set(onSecond.map(({ partition }) => JSON.stringify(partition)))]
    expect(partitions).toEqual(['null', '{"number":1,"total":1,"kind":"partition"}'])
  })
})
