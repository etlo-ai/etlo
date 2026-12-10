import { afterEach, describe, expect, test } from 'bun:test'
import { MAX_EVOLVED_COLUMNS, type ConnectorSpecInput } from '@etlo/connector-sdk'
import type { WriteMode } from '../shared/types.ts'
import {
  cleanup,
  duckdbOf,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { resetWarehouseAndMeta } from '../testing/sync-reset.ts'

afterEach(cleanup)

type PageHandler = (url: URL) => Response

function startApi(handle: () => PageHandler) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: (request) => handle()(new URL(request.url)),
  })
  onCleanup(() => server.stop(true))
  return `http://127.0.0.1:${server.port}`
}

async function columnTypes(
  engine: Awaited<ReturnType<typeof openTestEngine>>,
  source: string,
  table: string,
) {
  const rows = await duckdbOf(engine).rows<{ column_name: string; data_type: string }>(
    `select column_name, data_type from duckdb_columns()
     where schema_name = $source and table_name = $table`,
    { source, table },
  )
  return Object.fromEntries(rows.map((row) => [row.column_name, row.data_type]))
}

const sharedEvolveEngine = onceForAllTests(() => openTestEngine({ allowPrivateNetwork: true }))

async function openEvolvingSource(
  stream: ConnectorSpecInput['streams'][number],
  mode: WriteMode,
  baseUrl: string,
) {
  const engine = await sharedEvolveEngine()
  await resetWarehouseAndMeta(engine, ['evolving'])
  await engine.saveConnector(owner, {
    id: 'evolving',
    name: 'Evolving',
    hosts: ['127.0.0.1'],
    baseUrl,
    streams: [stream],
  })
  await workspaceOf(engine).saveSource({
    id: 'evolving',
    name: 'Evolving',
    connector: 'evolving',
    config: {},
    streams: { [stream.name]: { enabled: true, mode } },
  })
  return engine
}

describe('DuckDB live schema evolution (schemaDrift: evolve)', () => {
  test.each(['merge', 'overwrite', 'append', 'append_history'] as const)(
    'adds and widens evolved columns in place across multi-page reads in %s mode, emitting trace and warnings',
    async (mode) => {
      const pages: Record<string, unknown[]> = {
        '1': [
          {
            id: 1,
            updated_at: '2026-01-01T00:00:00Z',
            score: 10,
            when: '2026-01-01',
            flag: true,
            payload: 1,
            deferred: null,
          },
        ],
        '2': [
          {
            id: 2,
            updated_at: '2026-01-02T00:00:00Z',
            score: 10.5,
            when: '2026-01-02T12:00:00Z',
            flag: 'yes',
            payload: { nested: [1, 2] },
            deferred: 'later',
          },
        ],
        '3': [
          {
            id: 3,
            updated_at: '2026-01-03T00:00:00Z',
            score: 'N/A',
            when: 'tbd',
            flag: false,
            payload: 'scalar',
            deferred: 'ok',
          },
        ],
      }
      const base = startApi(() => (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? []))
      const engine = await openEvolvingSource(
        {
          name: 'event',
          path: '/events',
          primaryKey: ['id'],
          incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
          pagination: { type: 'page', param: 'page' },
          schemaDrift: 'evolve',
          schema: {
            type: 'object',
            properties: {
              id: { type: 'integer' },
              updated_at: { type: 'string', format: 'date-time' },
            },
          },
        },
        mode,
        base,
      )

      const outcome = await engine.sync(owner, 'evolving')
      expect(outcome.status).toBe('succeeded')

      const types = await columnTypes(engine, 'evolving', 'event')
      expect(types.score).toBe('VARCHAR')
      expect(types.when).toBe('VARCHAR')
      expect(types.flag).toBe('VARCHAR')
      expect(types.payload).toBe('JSON')
      expect(types.deferred).toBe('VARCHAR')

      const rows = await duckdbOf(engine).rows<{
        id: number
        score: string
        when: string
        flag: string
        payload: string
        deferred: string | null
      }>(
        'select id, score, "when", flag, payload::varchar as payload, deferred from evolving.event order by id',
      )
      expect(rows).toEqual([
        { id: 1, score: '10.0', when: '2026-01-01 00:00:00', flag: 'true', payload: '1', deferred: null },
        {
          id: 2,
          score: '10.5',
          when: '2026-01-02 12:00:00',
          flag: 'yes',
          payload: '{"nested":[1,2]}',
          deferred: 'later',
        },
        { id: 3, score: 'N/A', when: 'tbd', flag: 'false', payload: '"scalar"', deferred: 'ok' },
      ])

      const trace = (await engine.syncTrace(owner, 'evolving'))!
      expect(trace.streams[0]!.widenedColumns).toEqual([
        { column: 'score', from: 'BIGINT', to: 'DOUBLE' },
        { column: 'when', from: 'DATE', to: 'TIMESTAMP' },
        { column: 'flag', from: 'BOOLEAN', to: 'VARCHAR' },
        { column: 'payload', from: 'BIGINT', to: 'JSON' },
        { column: 'score', from: 'DOUBLE', to: 'VARCHAR' },
        { column: 'when', from: 'TIMESTAMP', to: 'VARCHAR' },
      ])
      expect(outcome.warnings).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/event\.score.*BIGINT.*DOUBLE/),
          expect.stringMatching(/event\.score.*DOUBLE.*VARCHAR/),
          expect.stringMatching(/event\.when.*DATE.*TIMESTAMP/),
          expect.stringMatching(/event\.when.*TIMESTAMP.*VARCHAR/),
          expect.stringMatching(/event\.flag.*BOOLEAN.*VARCHAR/),
          expect.stringMatching(/event\.payload.*BIGINT.*JSON/),
        ]),
      )

      if (mode === 'append_history') {
        const current = await duckdbOf(engine).rows<{ id: number; score: string }>(
          'select id, score from evolving.event__current order by id',
        )
        expect(current).toEqual([
          { id: 1, score: '10.0' },
          { id: 2, score: '10.5' },
          { id: 3, score: 'N/A' },
        ])
      }
    },
  )

  test('append_history preserves all historical versions when widening across syncs', async () => {
    let batch: unknown[] = [{ id: 1, score: 10 }]
    const base = startApi(() => (url) => Response.json(url.searchParams.get('page') === '1' ? batch : []))
    const engine = await openEvolvingSource(
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      'append_history',
      base,
    )

    expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')
    expect((await columnTypes(engine, 'evolving', 'event')).score).toBe('BIGINT')

    batch = [{ id: 1, score: 'N/A', extra_note: 'changed' }]
    const second = await engine.sync(owner, 'evolving')
    expect(second.status).toBe('succeeded')
    expect((await columnTypes(engine, 'evolving', 'event')).score).toBe('VARCHAR')
    expect(second.warnings).toEqual([expect.stringMatching(/event\.score.*BIGINT.*VARCHAR/)])

    const history = await duckdbOf(engine).rows<{
      id: number
      score: string
      extra_note: string | null
      _active: boolean
    }>('select id, score, extra_note, _active from evolving.event order by _active, score')
    expect(history).toEqual([
      { id: 1, score: '10', extra_note: null, _active: false },
      { id: 1, score: 'N/A', extra_note: 'changed', _active: true },
    ])

    const current = await duckdbOf(engine).rows<{ id: number; score: string; extra_note: string }>(
      'select id, score, extra_note from evolving.event__current',
    )
    expect(current).toEqual([{ id: 1, score: 'N/A', extra_note: 'changed' }])

    batch = [{ id: 1, score: 42, extra_note: 'back to int' }]
    const third = await engine.sync(owner, 'evolving')
    expect(third.status).toBe('succeeded')
    expect(third.warnings).toEqual([])
    expect((await columnTypes(engine, 'evolving', 'event')).score).toBe('VARCHAR')
  })

  test('explicitly declared columns never auto-widen and keep misfits in _sync_errors', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, points: 3, score: 10 }],
      '2': [{ id: 2, points: 'lots', score: 'N/A' }],
    }
    const base = startApi(() => (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? []))
    const engine = await openEvolvingSource(
      {
        name: 'ticket',
        path: '/tickets',
        primaryKey: ['id'],
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, points: { type: 'integer' } },
        },
      },
      'merge',
      base,
    )

    const outcome = await engine.sync(owner, 'evolving')
    expect(outcome.status).toBe('succeeded')
    const types = await columnTypes(engine, 'evolving', 'ticket')
    expect(types.points).toBe('BIGINT')
    expect(types.score).toBe('VARCHAR')

    const rows = await duckdbOf(engine).rows<{
      id: number
      points: number | null
      score: string
      errors: string | null
    }>('select id, points, score, _sync_errors::varchar as errors from evolving.ticket order by id')
    expect(rows).toEqual([
      { id: 1, points: 3, score: '10', errors: null },
      {
        id: 2,
        points: null,
        score: 'N/A',
        errors: JSON.stringify([{ column: 'points', value: 'lots', error: 'BIGINT: not a number' }]),
      },
    ])
  })

  test('caps evolved columns at 500 across syncs and routes overflow to _extra with a single warning', async () => {
    const makeRow = (id: number, from: number, to: number) => {
      const row: Record<string, unknown> = { id }
      for (let i = from; i <= to; i++) row[`c_${i}`] = i
      return row
    }
    let batch: unknown[] = [makeRow(1, 1, 300)]
    const base = startApi(() => (url) => Response.json(url.searchParams.get('page') === '1' ? batch : []))
    const engine = await openEvolvingSource(
      {
        name: 'wide',
        path: '/wide',
        primaryKey: ['id'],
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
      'merge',
      base,
    )

    expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')

    batch = [makeRow(2, 301, MAX_EVOLVED_COLUMNS + 3)]
    const second = await engine.sync(owner, 'evolving')
    expect(second.status).toBe('succeeded')

    const types = await columnTypes(engine, 'evolving', 'wide')
    const evolvedNames = Object.keys(types).filter((name) => name.startsWith('c_'))
    expect(evolvedNames).toHaveLength(MAX_EVOLVED_COLUMNS)
    expect(types._extra).toBe('JSON')

    const [row] = await duckdbOf(engine).rows<{ extra: string }>(
      'select _extra::varchar as extra from evolving.wide where id = 2',
    )
    expect(JSON.parse(row!.extra)).toEqual({ c_501: 501, c_502: 502, c_503: 503 })
    const capWarnings = second.warnings.filter((w) => w.includes('500') && w.includes('_extra'))
    expect(capWarnings).toHaveLength(1)
  })

  test('supports empty schema.properties with dynamic primaryKey and incremental cursorField across syncs', async () => {
    const sinceSeen: (string | null)[] = []
    let batch: unknown[] = [
      { id: 1, updated_at: '2026-01-01T00:00:00Z', title: 'First' },
      { id: 2, updated_at: '2026-01-02T00:00:00Z', title: 'Second' },
    ]
    const base = startApi(() => (url) => {
      if (url.searchParams.get('page') === '1') sinceSeen.push(url.searchParams.get('since'))
      return Response.json(url.searchParams.get('page') === '1' ? batch : [])
    })
    const engine = await openEvolvingSource(
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since', order: 'asc' },
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: {} },
      },
      'merge',
      base,
    )

    expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')
    expect(sinceSeen).toEqual([null])

    batch = [{ id: 3, updated_at: '2026-01-03T00:00:00Z', title: 'Third', priority: 1 }]
    expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')
    expect(sinceSeen).toEqual([null, '2026-01-02T00:00:00.000Z'])

    const rows = await duckdbOf(engine).rows<{ id: number; title: string; priority: number | null }>(
      'select id, title, priority from evolving.event order by id',
    )
    expect(rows).toEqual([
      { id: 1, title: 'First', priority: null },
      { id: 2, title: 'Second', priority: null },
      { id: 3, title: 'Third', priority: 1 },
    ])
  })

  test('fails at runtime when an empty-schema stream with primaryKey receives a record missing its key', async () => {
    const base = startApi(() => () => Response.json([{ title: 'no id here' }]))
    const engine = await openEvolvingSource(
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        schemaDrift: 'evolve',
        schema: { type: 'object', properties: {} },
      },
      'merge',
      base,
    )

    const outcome = await engine.sync(owner, 'evolving')
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('id')
  })

  test('evolves and widens columns alongside declared nested objects and child tables', async () => {
    const pages: Record<string, unknown[]> = {
      '1': [{ id: 1, author: { name: 'Ada' }, tags: ['a', 'b'], score: 10 }],
      '2': [{ id: 2, author: { name: 'Grace' }, tags: ['c'], score: 'high' }],
    }
    const base = startApi(() => (url) => Response.json(pages[url.searchParams.get('page') ?? '1'] ?? []))
    const engine = await openEvolvingSource(
      {
        name: 'post',
        path: '/posts',
        primaryKey: ['id'],
        pagination: { type: 'page', param: 'page' },
        schemaDrift: 'evolve',
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            author: { type: 'object', properties: { name: { type: 'string' } } },
            tags: { type: 'array', singular: 'tag', items: { type: 'string' } },
          },
        },
      },
      'merge',
      base,
    )

    const outcome = await engine.sync(owner, 'evolving')
    expect(outcome.status).toBe('succeeded')
    const rows = await duckdbOf(engine).rows<{ id: number; author_name: string; score: string }>(
      'select id, author_name, score from evolving.post order by id',
    )
    expect(rows).toEqual([
      { id: 1, author_name: 'Ada', score: '10' },
      { id: 2, author_name: 'Grace', score: 'high' },
    ])
    const tags = await duckdbOf(engine).rows<{ post_id: number; value: string }>(
      'select post_id, value from evolving.post_tag order by post_id, value',
    )
    expect(tags).toEqual([
      { post_id: 1, value: 'a' },
      { post_id: 1, value: 'b' },
      { post_id: 2, value: 'c' },
    ])
  })

  test.each(['merge', 'overwrite'] as const)(
    'pins evolved colliding field names across syncs in %s mode even when field order reverses, never spawning cost_3',
    async (mode) => {
      let batch: unknown[] = [{ id: 1, 'Cost?': 10, 'Cost!': 20 }]
      const base = startApi(() => (url) => Response.json(url.searchParams.get('page') === '1' ? batch : []))
      const engine = await openEvolvingSource(
        {
          name: 'metric',
          path: '/metrics',
          primaryKey: ['id'],
          pagination: { type: 'page', param: 'page' },
          schemaDrift: 'evolve',
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
        mode,
        base,
      )

      expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')
      expect(Object.keys(await columnTypes(engine, 'evolving', 'metric'))).toEqual(
        expect.arrayContaining(['id', 'cost', 'cost_2']),
      )

      batch = [{ id: 2, 'Cost!': 40, 'Cost?': 30 }]
      expect((await engine.sync(owner, 'evolving')).status).toBe('succeeded')

      const types = await columnTypes(engine, 'evolving', 'metric')
      expect(types.cost).toBe('BIGINT')
      expect(types.cost_2).toBe('BIGINT')
      expect(types.cost_3).toBeUndefined()

      const rows = await duckdbOf(engine).rows<{ id: number; cost: number; cost_2: number }>(
        'select id, cost, cost_2 from evolving.metric order by id',
      )
      expect(rows).toEqual(
        mode === 'merge'
          ? [
              { id: 1, cost: 10, cost_2: 20 },
              { id: 2, cost: 30, cost_2: 40 },
            ]
          : [{ id: 2, cost: 30, cost_2: 40 }],
      )
    },
  )
})
