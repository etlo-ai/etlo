import { afterEach, describe, expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { defineConnector, type ReadMessage, type StreamSchema } from '@etlo/connector-sdk'
import { connectorFromSpec, parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import type { Destination } from './destination.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  recordingLogger,
  testStreamSync,
} from '../testing/harness.ts'
import { resetDuckDbSync } from '../testing/sync-reset.ts'
import type { Engine } from '../engine.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

async function freshEngine() {
  const engine = await sharedEngine()
  await resetDuckDbSync(duckdbOf(engine), ['test'])
  return engine
}

const stream = (overrides: Partial<StreamSchema> = {}): StreamSchema => ({
  name: 'events',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: { id: 'BIGINT', value: 'VARCHAR' },
  ...overrides,
})

const records = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: from + i, value: `v${from + i}` }))

const paged = (count: number, size: number, failAt = Infinity) =>
  async function* (state: unknown): AsyncGenerator<ReadMessage> {
    for (let page = (state as { page?: number } | undefined)?.page ?? 0; page < count; page++) {
      if (page === failAt) throw new Error('source failed')
      yield { type: 'records', records: records(page * size, size) }
      yield { type: 'checkpoint', state: { page: page + 1 } }
    }
  }

const connectorFor = (read: (state: unknown) => AsyncIterable<ReadMessage>) =>
  defineConnector({
    id: 'test',
    name: 'Test',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [],
    read: (_ctx, { state }) => read(state),
  })

const rows = <T = Record<string, unknown>>(engine: Engine, sql: string) => duckdbOf(engine).rows<T>(sql)
const ids = async (engine: Engine) =>
  (await rows<{ id: number }>(engine, `select id::int as id from test.events order by id`)).map((r) => r.id)
async function savedState(engine: Engine) {
  const [saved] = await rows<{ state: string }>(engine, `select state from _sync.stream_state`)
  return saved ? JSON.parse(saved.state) : undefined
}

function instrumented(
  engine: Engine,
  hooks: {
    batchHint?: Destination['batchHint']
    beforeWrite?: (size: number, n: number) => void | Promise<void>
  },
): Destination {
  const duckdb = new DuckDBDestination(duckdbOf(engine))
  let writes = 0
  return {
    state: duckdb.state,
    batchHint: hooks.batchHint,
    close: () => duckdb.close(),
    commitSource: (namespace, writers, checkpoint) => duckdb.commitSource(namespace, writers, checkpoint),
    async openStream(layout, options) {
      const writer = await duckdb.openStream(layout, options)
      const write = writer.write.bind(writer)
      const writeColumns = writer.writeColumns.bind(writer)
      writer.write = async (batch, children) => {
        await hooks.beforeWrite?.(batch.length, ++writes)
        await write(batch, children)
      }
      writer.writeColumns = async (batches) => {
        await hooks.beforeWrite?.(
          batches.reduce((n, b) => n + b.rowCount, 0),
          ++writes,
        )
        await writeColumns(batches)
      }
      return writer
    },
  }
}

describe('commits and checkpoints', () => {
  test('a destination failure mid-stream keeps state and data in step, and the next read resumes there', async () => {
    const engine = await freshEngine()
    const connector = connectorFor(paged(5, 2))
    const flaky = instrumented(engine, {
      batchHint: { maxBytes: 1 << 20, maxRecords: 2 },
      beforeWrite: (_size, n) => {
        if (n === 3) throw new Error('disk full')
      },
    })
    const failing = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector, destination: flaky, tuning: { commit: { bytes: 0 } } },
    )
    await expect(failing.sync()).rejects.toThrow('disk full')
    expect(await savedState(engine)).toEqual({ page: 2 })
    expect(await ids(engine)).toEqual([0, 1, 2, 3])

    await testStreamSync(engine, { stream: stream(), mode: 'merge' }, { connector }).sync()
    expect(await ids(engine)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
    expect(await savedState(engine)).toEqual({ page: 5 })
  })

  test('tiny checkpoints are batched into one commit at the end, which keeps the last of them', async () => {
    const engine = await freshEngine()
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(paged(50, 1)) },
    )
    await sync.sync()
    expect(sync.progress).toEqual({ records: 50, pages: 50, errorRows: 0, commits: 1 })
    expect(await savedState(engine)).toEqual({ page: 50 })
    expect(await ids(engine)).toHaveLength(50)
  })

  test('a source failure still commits up to its last checkpoint', async () => {
    const engine = await freshEngine()
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(paged(5, 3, 3)) },
    )
    await expect(sync.sync()).rejects.toThrow('source failed')
    expect(sync.progress.commits).toBe(1)
    expect(await ids(engine)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(await savedState(engine)).toEqual({ page: 3 })
  })

  test('records past the last checkpoint are not committed when the source fails', async () => {
    const engine = await freshEngine()
    async function* read(): AsyncGenerator<ReadMessage> {
      yield { type: 'records', records: records(0, 2) }
      yield { type: 'checkpoint', state: { at: 2 } }
      yield { type: 'records', records: records(2, 2) }
      throw new Error('source failed')
    }
    const sync = testStreamSync(
      engine,
      { stream: stream({ primaryKey: [] }), mode: 'append' },
      { connector: connectorFor(read) },
    )
    await expect(sync.sync()).rejects.toThrow('source failed')
    expect(await ids(engine)).toEqual([0, 1])
    expect(await savedState(engine)).toEqual({ at: 2 })
  })

  test('a source failure after records past its checkpoint were written keeps only the commit before', async () => {
    const engine = await freshEngine()
    await testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(paged(1, 2)) },
    ).sync()

    async function* read(): AsyncGenerator<ReadMessage> {
      yield { type: 'records', records: records(2, 2) }
      yield { type: 'checkpoint', state: { page: 2 } }
      yield { type: 'records', records: records(4, 2) }
      throw new Error('source failed')
    }
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(read), tuning: { batch: { maxRecords: 2 } } },
    )
    await expect(sync.sync()).rejects.toThrow('source failed')
    expect(sync.progress.commits).toBe(0)
    expect(await ids(engine)).toEqual([0, 1])
    expect(await savedState(engine)).toEqual({ page: 1 })
  })

  test('a stop commits up to the last checkpoint and drops what came after', async () => {
    const engine = await freshEngine()
    const stop = new AbortController()
    async function* read(): AsyncGenerator<ReadMessage> {
      yield { type: 'records', records: records(0, 2) }
      yield { type: 'checkpoint', state: { at: 2 } }
      yield { type: 'records', records: records(2, 2) }
      stop.abort()
      yield { type: 'records', records: records(4, 2) }
      yield { type: 'checkpoint', state: { at: 6 } }
    }
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(read), ctx: { ...connectorContext(), signal: stop.signal } },
    )
    await expect(sync.sync()).rejects.toThrow()
    expect(await ids(engine)).toEqual([0, 1])
    expect(await savedState(engine)).toEqual({ at: 2 })
  })

  test('a checkpoint that takes one back is saved at once, so a record that fails the stream right after leaves it saved', async () => {
    const engine = await freshEngine()
    await testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(paged(3, 2)) },
    ).sync()
    expect(await savedState(engine)).toEqual({ page: 3 })

    async function* read(): AsyncGenerator<ReadMessage> {
      yield { type: 'checkpoint', state: { page: 1 }, takesBack: true }
      yield { type: 'records', records: [{ id: 'not a number', value: 'misfit in the key' }] }
    }
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      { connector: connectorFor(read) },
    )
    await expect(sync.sync()).rejects.toThrow()

    expect(await savedState(engine)).toEqual({ page: 1 })
  })

  test('a full read commits as its records pile up, with no checkpoint, so its rows show before it ends', async () => {
    const engine = await freshEngine()
    const visible: number[] = []
    async function* read(): AsyncGenerator<ReadMessage> {
      for (let page = 0; page < 3; page++) {
        yield { type: 'records', records: records(page * 2, 2) }
        visible.push((await ids(engine)).length)
      }
    }
    const sync = testStreamSync(
      engine,
      { stream: stream({ syncMode: 'snapshot' }), mode: 'merge' },
      { connector: connectorFor(read), tuning: { batch: { maxRecords: 2 }, commit: { bytes: 0 } } },
    )
    await sync.sync()
    expect(visible).toEqual([2, 4, 6])
    expect(await ids(engine)).toEqual([0, 1, 2, 3, 4, 5])
    expect(await savedState(engine)).toBeUndefined()
  })

  describe('on time', () => {
    const PAGE_MS = 500
    const pagesOf = (
      count: number,
      size: number,
      clock: { ms: number },
      after?: (page: number) => Promise<void>,
    ) =>
      async function* (): AsyncGenerator<ReadMessage> {
        for (let page = 0; page < count; page++) {
          clock.ms += PAGE_MS
          yield { type: 'records', records: records(page * size, size) }
          await after?.(page)
        }
      }

    test('a slow full read of a few records a second shows its rows once the commit interval has passed, long before a batch fills', async () => {
      const engine = await freshEngine()
      const clock = { ms: 0 }
      const visible: number[] = []
      const read = pagesOf(40, 3, clock, async () => {
        visible.push((await ids(engine)).length)
      })
      const sync = testStreamSync(
        engine,
        { stream: stream({ syncMode: 'snapshot' }), mode: 'merge' },
        { connector: connectorFor(read), nowMs: () => clock.ms },
      )
      await sync.sync()

      expect(visible.slice(0, 19)).toEqual(Array.from({ length: 19 }, () => 0))
      expect(visible[19]).toBe(60)
      expect(visible[39]).toBe(120)
      expect(sync.progress.commits).toBe(3)
      expect(await ids(engine)).toHaveLength(120)
      expect(await savedState(engine)).toBeUndefined()
    })

    test('a fast full read, filling a batch well within the commit interval, commits only on full batches as before', async () => {
      const engine = await freshEngine()
      const clock = { ms: 0 }
      const visible: number[] = []
      const read = pagesOf(60, 1, clock, async () => {
        visible.push((await ids(engine)).length)
      })
      const sync = testStreamSync(
        engine,
        { stream: stream({ syncMode: 'snapshot' }), mode: 'merge' },
        {
          connector: connectorFor(read),
          nowMs: () => clock.ms,
          tuning: { batch: { maxRecords: 4 }, commit: { intervalMs: 5 * PAGE_MS } },
        },
      )
      await sync.sync()

      const committedAt = visible.flatMap((count, page) => (count > (visible[page - 1] ?? 0) ? [count] : []))
      expect(committedAt).toEqual([8, 16, 24, 32, 40, 48, 56])
      expect(sync.progress.commits).toBe(8)
    })

    test('an incremental read waits for a checkpoint however long its pages take, since rows past one may not commit', async () => {
      const engine = await freshEngine()
      const clock = { ms: 0 }
      const visible: number[] = []
      const read = pagesOf(40, 3, clock, async () => {
        visible.push((await ids(engine)).length)
      })
      await testStreamSync(
        engine,
        { stream: stream({ primaryKey: [] }), mode: 'append' },
        { connector: connectorFor(read), nowMs: () => clock.ms },
      ).sync()

      expect(new Set(visible)).toEqual(new Set([0]))
      expect(await ids(engine)).toHaveLength(120)
    })

    for (const mode of ['overwrite', 'merge'] as const) {
      test(`a slow full read whose table is ${mode === 'overwrite' ? 'replaced' : 'rebuilt'} at its end shows nothing on time`, async () => {
        const engine = await freshEngine()
        const clock = { ms: 0 }
        const keyed = stream({ syncMode: 'snapshot' })
        const builtIn = mode === 'overwrite' ? 'overwrite' : 'append'
        await testStreamSync(
          engine,
          { stream: keyed, mode: builtIn },
          { connector: connectorFor(paged(1, 2)) },
        ).sync()
        const visible: number[] = []
        const read = pagesOf(40, 3, clock, async () => {
          visible.push((await ids(engine)).length)
        })
        const sync = testStreamSync(
          engine,
          { stream: keyed, mode },
          { connector: connectorFor(read), nowMs: () => clock.ms },
        )
        await sync.sync()

        expect(new Set(visible)).toEqual(new Set([2]))
        expect(await ids(engine)).toHaveLength(120)
      })
    }
  })

  for (const mode of ['merge', 'append_history'] as const) {
    test(`a full read in ${mode} that fails after a commit leaves the rows it didn't reach as they were`, async () => {
      const engine = await freshEngine()
      const full = { stream: stream({ syncMode: 'snapshot' }), mode }
      const tuning = { batch: { maxRecords: 2 }, commit: { bytes: 0 } }
      await testStreamSync(engine, full, { connector: connectorFor(paged(3, 2)), tuning }).sync()

      async function* failing(): AsyncGenerator<ReadMessage> {
        yield {
          type: 'records',
          records: [records(0, 2), records(2, 1)].flat().map((r) => ({ ...r, value: 'new' })),
        }
        throw new Error('source failed')
      }
      const sync = testStreamSync(engine, full, { connector: connectorFor(failing), tuning })
      await expect(sync.sync()).rejects.toThrow('source failed')
      expect(sync.progress.commits).toBe(1)

      const table = mode === 'merge' ? 'test.events' : 'test.events__current'
      const stored = await rows<{ id: number; value: string; deleted: boolean }>(
        engine,
        `select id::int as id, value, _deleted as deleted from ${table} order by id`,
      )
      expect(stored).toEqual([
        { id: 0, value: 'new', deleted: false },
        { id: 1, value: 'new', deleted: false },
        { id: 2, value: 'v2', deleted: false },
        { id: 3, value: 'v3', deleted: false },
        { id: 4, value: 'v4', deleted: false },
        { id: 5, value: 'v5', deleted: false },
      ])
    })
  }

  test('overwrite and full reads keep no checkpoint, so each read starts from nothing', async () => {
    const engine = await freshEngine()
    const given: unknown[] = []
    const connector = connectorFor((state) => {
      given.push(state)
      return paged(2, 2)(state)
    })
    const overwrite = { stream: stream({ primaryKey: [] }), mode: 'overwrite' } as const
    const fullRead = { stream: stream({ name: 'full', syncMode: 'snapshot' }), mode: 'merge' } as const
    for (let i = 0; i < 2; i++) {
      await testStreamSync(engine, overwrite, { connector }).sync()
      await testStreamSync(engine, fullRead, { connector }).sync()
    }
    expect(given).toEqual([undefined, undefined, undefined, undefined])
    expect(await savedState(engine)).toBeUndefined()
  })
})

describe('partitions', () => {
  const repoStream = (syncMode: StreamSchema['syncMode']) =>
    stream({ syncMode, columns: { id: 'BIGINT', repo: 'VARCHAR', value: 'VARCHAR' } })
  const inRepos = (...repos: string[]) => repos.map((repo, id) => ({ id, repo, value: repo }))
  const deletedIds = async (engine: Engine) =>
    (
      await rows<{ id: number }>(engine, `select id::int as id from test.events where _deleted order by id`)
    ).map((r) => r.id)
  const readOf = (...messages: ReadMessage[]) =>
    connectorFor(async function* () {
      yield* messages
    })

  test('a skipped partition with a value in no column keeps every row of the stream', async () => {
    const engine = await freshEngine()
    const full = { stream: repoStream('snapshot'), mode: 'merge' } as const
    const first = readOf({ type: 'records', records: inRepos('a', 'b', 'c') })
    await testStreamSync(engine, full, { connector: first }).sync()

    const second = readOf(
      { type: 'records', records: inRepos('a') },
      { type: 'skipped', partition: { repo: 'b', team: 'x' } },
    )
    await testStreamSync(engine, full, { connector: second }).sync()
    expect(await deletedIds(engine)).toEqual([])
  })

  test('a partition list with a value in no column marks no partition removed', async () => {
    const engine = await freshEngine()
    const incremental = { stream: repoStream('incremental'), mode: 'merge' } as const
    const first = readOf(
      { type: 'partitions', partitions: [{ repo: 'a' }, { repo: 'b' }] },
      { type: 'records', records: inRepos('a', 'b') },
    )
    await testStreamSync(engine, incremental, { connector: first }).sync()

    const second = readOf({ type: 'partitions', partitions: [{ repo: 'a' }, { team: 'x' }] })
    await testStreamSync(engine, incremental, { connector: second }).sync()
    expect(await deletedIds(engine)).toEqual([])
  })
})

describe('progress', () => {
  test('an empty records message counts as a page and reports progress', async () => {
    const engine = await freshEngine()
    async function* read(): AsyncGenerator<ReadMessage> {
      yield { type: 'records', records: records(0, 2) }
      yield { type: 'records', records: [] }
      yield { type: 'records', records: [] }
    }
    const reported: [number, number, number][] = []
    const lines: (string | undefined)[] = []
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      {
        connector: connectorFor(read),
        progress: (progress, line) => {
          reported.push([progress.records, progress.pages, progress.commits])
          lines.push(line)
        },
      },
    )
    await sync.sync()
    expect(reported).toEqual([
      [2, 1, 0],
      [2, 2, 0],
      [2, 3, 0],
      [2, 3, 1],
    ])
    expect(lines).toEqual([
      'events: 2 records, 1 page',
      'events: 2 records, 2 pages',
      'events: 2 records, 3 pages',
      undefined,
    ])
    expect(sync.stats()).toEqual({ stream: 'events', records: 2, pages: 3, seconds: expect.any(Number) })
  })

  test('bad values are counted in the progress line, not fatal', async () => {
    const engine = await freshEngine()
    async function* read(): AsyncGenerator<ReadMessage> {
      yield {
        type: 'records',
        records: [
          { id: 1, value: 'a' },
          { id: 'two', value: 'b' },
        ],
      }
    }
    const lines: (string | undefined)[] = []
    const sync = testStreamSync(
      engine,
      { stream: stream({ syncMode: 'snapshot', primaryKey: [] }), mode: 'overwrite' },
      { connector: connectorFor(read), progress: (_progress, line) => lines.push(line) },
    )
    await sync.sync()
    expect(sync.progress.errorRows).toBe(1)
    expect(lines[0]).toBe('events: 2 records (1 with bad values), 1 page')
  })

  test("a declarative stream's value that doesn't fit is NULL, listed in _sync_errors and counted as bad", async () => {
    const engine = await freshEngine()
    const pages = [
      { id: 1, points: 3 },
      { id: 2, points: 'lots' },
    ]
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => Response.json(pages) })
    try {
      const parsed = parseConnectorSpec({
        id: 'tickets',
        name: 'Tickets',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'ticket',
            path: '/tickets',
            primaryKey: ['id'],
            schemaDrift: 'drop',
            schema: { type: 'object', properties: { id: { type: 'integer' }, points: { type: 'integer' } } },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [ticket] = await connector.discover(connectorContext(), { landed: [] })
      const lines: (string | undefined)[] = []
      const sync = testStreamSync(
        engine,
        { stream: ticket!, mode: 'merge' },
        { connector, progress: (_progress, line) => lines.push(line) },
      )
      await sync.sync()

      const stored = await rows<{ id: number; points: number | null; errors: string | null }>(
        engine,
        `select id::int as id, points::int as points, _sync_errors::varchar as errors from test.ticket order by id`,
      )
      expect(stored.map(({ id, points }) => ({ id, points }))).toEqual([
        { id: 1, points: 3 },
        { id: 2, points: null },
      ])
      expect(stored[0]!.errors).toBeNull()
      expect(JSON.parse(stored[1]!.errors!)).toEqual([
        { column: 'points', value: 'lots', error: 'BIGINT: not a number' },
      ])
      expect(sync.progress.errorRows).toBe(1)
      expect(lines[0]).toBe('ticket: 2 records (1 with bad values), 1 page')
    } finally {
      await server.stop(true)
    }
  })

  test.each([
    ['text', '[{"id":"1311706813464461312"},{"id":"1311706813464461313"}]'],
    ['JSON numbers', '[{"id":1311706813464461312},{"id":1311706813464461313}]'],
  ])("a declarative stream's ids past 2^53 sent as %s land exactly, one row each", async (_sent, body) => {
    const engine = await freshEngine()
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(body, { headers: { 'content-type': 'application/json' } }),
    })
    try {
      const parsed = parseConnectorSpec({
        id: 'tweets',
        name: 'Tweets',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'tweet',
            path: '/tweets',
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [tweet] = await connector.discover(connectorContext(), { landed: [] })
      const sync = testStreamSync(engine, { stream: tweet!, mode: 'merge' }, { connector })
      await sync.sync()

      const stored = await rows<{ id: string; errors: string | null }>(
        engine,
        `select id::varchar as id, _sync_errors::varchar as errors from test.tweet order by id`,
      )
      expect(stored).toEqual([
        { id: '1311706813464461312', errors: null },
        { id: '1311706813464461313', errors: null },
      ])
    } finally {
      await server.stop(true)
    }
  })
})

describe('an ascending declarative read found out of order', () => {
  const FIRST_MS = Date.UTC(2026, 0, 1, 5)
  const LATE_BY = 200
  const at = (second: number) => new Date(FIRST_MS + second * 1000).toISOString()
  const listedLate = (second: number) => second % 7 === 6
  const inOrder = (count: number) =>
    Array.from({ length: count }, (_, second) => ({ id: second + 1, updated: at(second) }))
  const asListed = (count: number) =>
    inOrder(count)
      .map((record, second) => ({ record, listed: listedLate(second) ? second + LATE_BY : second }))
      .sort((a, b) => a.listed - b.listed)
      .map(({ record }) => record)

  async function servedFeed(listed: { id: number; updated: string }[]) {
    const feed = { listed, failingPage: undefined as number | undefined }
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        const page = Number(url.searchParams.get('page'))
        if (page === feed.failingPage) return Response.json({ message: 'bad request' }, { status: 400 })
        const since = url.searchParams.get('since') ?? ''
        const kept = feed.listed.filter((record) => record.updated >= since)
        return Response.json(kept.slice((page - 1) * 40, page * 40))
      },
    })
    const parsed = parseConnectorSpec({
      id: 'feed',
      name: 'Feed',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      streams: [
        {
          name: 'event',
          path: '/events',
          primaryKey: ['id'],
          pagination: { type: 'page', param: 'page', size: 40 },
          incremental: { cursorField: 'updated', param: 'since', order: 'asc', lookbackSeconds: 60 },
          schema: {
            type: 'object',
            properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
          },
        },
      ],
    })
    if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
    const connector = connectorFromSpec(parsed.spec)
    const [event] = await connector.discover(connectorContext(), { landed: [] })
    return { feed, connector, event: event!, stop: () => server.stop(true) }
  }

  test('the checkpoint taken back comes before the records of the page that broke the order, marked as taking one back', async () => {
    const { connector, event, stop } = await servedFeed(asListed(1_200))
    try {
      const messages: ReadMessage[] = []
      for await (const message of connector.read(connectorContext(), { stream: event, state: undefined })) {
        messages.push(message)
      }
      const firstListedLate = 7
      const brokeTheOrder = messages.findIndex(
        (message) =>
          message.type === 'records' && message.records.some((record) => record.id === firstListedLate),
      )
      const takenBack = messages.findIndex(
        (message) => message.type === 'checkpoint' && 'takesBack' in message,
      )

      expect(brokeTheOrder).toBeGreaterThan(0)
      expect(takenBack).toBe(brokeTheOrder - 1)
    } finally {
      await stop()
    }
  })

  const landedIds = async (engine: Engine) =>
    (await rows<{ n: number }>(engine, 'select count(distinct id)::int as n from test.event'))[0]!.n

  test.each([
    ['merge', 'a first sync'],
    ['append_history', 'a first sync'],
    ['merge', 'a later sync'],
    ['append_history', 'a later sync'],
  ] as const)(
    'in %s, %s that checkpointed before the misorder takes the checkpoint back, so the resume lands every record',
    async (mode, run) => {
      const engine = await freshEngine()
      const earlier = { id: 0, updated: at(-3600) }
      const { feed, connector, event, stop } = await servedFeed([earlier])
      try {
        const sync = () =>
          testStreamSync(
            engine,
            { stream: event, mode },
            { connector, tuning: { commit: { bytes: 0 } } },
          ).sync()
        if (run === 'a later sync') await sync()
        feed.listed = [...(run === 'a later sync' ? [earlier] : []), ...asListed(1_200)]

        feed.failingPage = 29
        await expect(sync()).rejects.toThrow('400')
        feed.failingPage = undefined
        await sync()

        expect(await landedIds(engine)).toBe(run === 'a later sync' ? 1_201 : 1_200)
      } finally {
        await stop()
      }
    },
  )
})

describe('a file stream', () => {
  test('lands every line of a gzipped JSON Lines body as a row, committing as it reads', async () => {
    const engine = await freshEngine()
    const lines = Array.from({ length: 2_500 }, (_, i) =>
      JSON.stringify({ id: i + 1, updated: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString() }),
    )
    const body = Bun.gzipSync(`${lines.join('\n')}\n`)
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(body) })
    try {
      const parsed = parseConnectorSpec({
        id: 'cards',
        name: 'Cards',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'card',
            path: '/cards.jsonl.gz',
            file: { format: 'jsonl' },
            primaryKey: ['id'],
            incremental: { cursorField: 'updated', order: 'asc' },
            schema: {
              type: 'object',
              properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
            },
          },
        ],
      })
      if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
      const connector = connectorFromSpec(parsed.spec)
      const [card] = await connector.discover(connectorContext(), { landed: [] })
      const heard: string[] = []
      const sync = testStreamSync(
        engine,
        { stream: card!, mode: 'merge' },
        {
          connector,
          tuning: { commit: { bytes: 0 } },
          commitLanded: (tables) => void heard.push(`landed ${tables.join(', ')}`),
          tablesCommitted: async (tables) => void heard.push(`ended ${tables.join(', ')}`),
        },
      )
      await sync.sync()

      const [stored] = await rows<{ n: number; last: number }>(
        engine,
        'select count(*)::int as n, max(id)::int as last from test.card',
      )
      expect(stored).toEqual({ n: 2_500, last: 2_500 })
      expect(sync.progress.pages).toBe(3)
      expect(heard.at(-1)).toBe('ended card')
      expect(heard.filter((told) => told === 'landed card').length).toBeGreaterThanOrEqual(3)
    } finally {
      await server.stop(true)
    }
  })
})

describe('batches', () => {
  test('are bounded by bytes as well as records', async () => {
    const engine = await freshEngine()
    const sizes: number[] = []
    async function* read(): AsyncGenerator<ReadMessage> {
      const big = Array.from({ length: 10 }, (_, i) => ({ id: i, value: 'x'.repeat(1000) }))
      yield { type: 'records', records: big }
    }
    const recording = instrumented(engine, { beforeWrite: (size) => void sizes.push(size) })
    await testStreamSync(
      engine,
      { stream: stream({ primaryKey: [] }), mode: 'append' },
      { connector: connectorFor(read), destination: recording, tuning: { batch: { maxBytes: 3000 } } },
    ).sync()
    expect(sizes).toEqual([3, 3, 3, 1])
  })

  test('a slow destination holds the source back', async () => {
    const engine = await freshEngine()
    let yielded = 0
    let written = 0
    let maxAhead = 0
    async function* read(): AsyncGenerator<ReadMessage> {
      for (let i = 0; i < 200; i++) {
        maxAhead = Math.max(maxAhead, yielded - written)
        yielded++
        yield { type: 'records', records: records(i, 1) }
      }
    }
    const slow = instrumented(engine, {
      batchHint: { maxBytes: 1 << 20, maxRecords: 10 },
      beforeWrite: async (size) => {
        await setImmediate()
        written += size
      },
    })
    await testStreamSync(
      engine,
      { stream: stream({ primaryKey: [] }), mode: 'append' },
      { connector: connectorFor(read), destination: slow },
    ).sync()
    expect(written).toBe(200)
    expect(maxAhead).toBeLessThanOrEqual(20)
    expect(maxAhead).toBeGreaterThan(10)
  })
})

describe('the tables a stream announces', () => {
  const SECRET = 'sk-test-0123456789abcdef'

  const failing = (at: 'start' | 'after-checkpoint') =>
    async function* (): AsyncGenerator<ReadMessage> {
      if (at === 'start') throw new Error('connection reset')
      yield { type: 'records', records: records(0, 2) }
      yield { type: 'checkpoint', state: { page: 1 } }
      throw new Error('connection reset')
    }

  async function failedStream(at: 'start' | 'after-checkpoint', mode: 'merge' | 'overwrite') {
    const engine = await freshEngine()
    const { log, lines } = recordingLogger()
    const announced: string[][] = []
    const sync = testStreamSync(
      engine,
      { stream: stream(), mode },
      {
        connector: connectorFor(failing(at)),
        ctx: { ...connectorContext(), secrets: { token: SECRET } },
        log,
        tuning: { commit: { bytes: 0 } },
        tablesCommitted: async (tables) => {
          announced.push(tables)
          throw new Error(`fingerprint read failed with token ${SECRET}`)
        },
      },
    )
    const error = await sync.sync().then(
      () => null,
      (caught: Error) => caught.message,
    )
    return { error, announced, warnings: lines.filter((line) => line.level === 'warn') }
  }

  test('a stream that ends announces its tables, with the current view in append_history', async () => {
    const engine = await freshEngine()
    const announced: string[][] = []
    await testStreamSync(
      engine,
      { stream: stream(), mode: 'append_history' },
      {
        connector: connectorFor(paged(1, 2)),
        tablesCommitted: async (tables) => void announced.push(tables),
      },
    ).sync()
    expect(announced).toEqual([['events', 'events__current']])
  })

  async function heardWhileReading(entry: Parameters<typeof testStreamSync>[1]) {
    const engine = await freshEngine()
    const heard: string[] = []
    await testStreamSync(engine, entry, {
      connector: connectorFor(paged(3, 2)),
      tuning: { batch: { maxRecords: 2 }, commit: { bytes: 0 } },
      commitLanded: (tables) => void heard.push(`landed ${tables.join(', ')}`),
      tablesCommitted: async (tables) => void heard.push(`ended ${tables.join(', ')}`),
    }).sync()
    return heard
  }

  test('each commit that lands while the stream is read is told to the run, before the stream ends', async () => {
    const incremental = await heardWhileReading({ stream: stream(), mode: 'merge' })
    expect(incremental).toEqual(['landed events', 'landed events', 'landed events', 'ended events'])
    const full = { stream: stream({ syncMode: 'snapshot' }), mode: 'append_history' } as const
    expect(await heardWhileReading(full)).toEqual([
      ...Array.from({ length: 4 }, () => 'landed events, events__current'),
      'ended events, events__current',
    ])
  })

  test('an overwrite tells of no commit while it is read: its table is swapped in at the end', async () => {
    const heard = await heardWhileReading({ stream: stream({ primaryKey: [] }), mode: 'overwrite' })
    expect(heard).toEqual(['ended events'])
  })

  test('a stream whose mode changed tells of no commit while it is read: the rebuild lands at the end', async () => {
    const engine = await freshEngine()
    const connector = connectorFor(paged(3, 2))
    await testStreamSync(engine, { stream: stream(), mode: 'append_history' }, { connector }).sync()
    const heard: string[] = []
    await testStreamSync(
      engine,
      { stream: stream(), mode: 'merge' },
      {
        connector,
        tuning: { batch: { maxRecords: 2 }, commit: { bytes: 0 } },
        commitLanded: () => void heard.push('landed'),
      },
    ).sync()
    expect(heard).toEqual([])
  })

  test('one that committed and then failed is re-checked; a re-check that fails too is logged, masked', async () => {
    const { error, announced, warnings } = await failedStream('after-checkpoint', 'merge')
    expect(error).toBe('connection reset')
    expect(announced).toEqual([['events']])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.message).toStartWith("[test] Couldn't re-check events after the stream ended early")
    expect(warnings[0]!.message).not.toContain(SECRET)
  })

  test('one that failed before its first commit is not re-checked', async () => {
    const { error, announced, warnings } = await failedStream('start', 'merge')
    expect(error).toBe('connection reset')
    expect(announced).toEqual([])
    expect(warnings).toEqual([])
  })

  test('an overwrite that committed and then failed is not re-checked: it publishes only once its read completes', async () => {
    const { error, announced } = await failedStream('after-checkpoint', 'overwrite')
    expect(error).toBe('connection reset')
    expect(announced).toEqual([])
  })
})
