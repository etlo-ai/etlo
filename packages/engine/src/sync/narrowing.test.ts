import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import type { WriteMode } from '../shared/types.ts'

const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString()

let issues: Record<string, { number: number; title: string; updated_at: string; labels: string[] }[]>
let broken: Set<string>
let requests: string[] = []

let api: ReturnType<typeof Bun.serve>
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url)
      requests.push(`${url.pathname}${url.search}`)
      const list = /^\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      const repository = list?.[1]
      if (!repository) return new Response('not found', { status: 404 })
      if (broken.has(repository)) return new Response('bad request', { status: 400 })
      const found = issues[repository]
      if (!found) return new Response('not found', { status: 404 })
      const since = url.searchParams.get('since') ?? ''
      return Response.json(found.filter((issue) => issue.updated_at > since))
    },
  })
})
afterAll(() => api.stop(true))
afterEach(cleanup)

const spec = (incremental: boolean, unpartitionedPath?: string) => ({
  id: 'code',
  name: 'Code',
  hosts: ['127.0.0.1'],
  baseUrl: `http://127.0.0.1:${api.port}`,
  config: [{ key: 'repositories', label: 'Repositories', type: 'list', required: true }],
  responseRules: [{ status: [404], action: 'skip', message: 'the repository is gone' }],
  streams: [
    {
      name: 'issue',
      path: unpartitionedPath ?? '/repos/{{ partition.repository }}/issues',
      ...(unpartitionedPath
        ? {}
        : { partition: { type: 'list', name: 'repository', config: 'repositories' } }),
      primaryKey: ['number'],
      schema: {
        type: 'object',
        properties: {
          number: { type: 'integer' },
          title: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
          labels: { type: 'array', singular: 'label', items: { type: 'string' } },
        },
      },
      ...(incremental ? { incremental: { cursorField: 'updated_at', param: 'since' } } : {}),
    },
  ],
})

async function openWith(incremental: boolean) {
  issues = {
    'acme/api': [{ number: 1, title: 'api 1', updated_at: day(1), labels: ['bug'] }],
    'acme/web': [{ number: 1, title: 'web 1', updated_at: day(2), labels: ['ui'] }],
  }
  broken = new Set()
  const engine = await openTestEngine({ allowPrivateNetwork: true, blank: true })
  const saved = await engine.saveConnector(owner, spec(incremental))
  expect(saved.result).toMatchObject({ saved: true })
  return engine
}

async function configure(engine: Engine, mode: WriteMode, repositories: string[]) {
  await workspaceOf(engine).saveSource({
    id: 'code',
    name: 'Code',
    connector: 'code',
    config: { repositories },
    streams: { issue: { mode } },
  })
}

async function sync(engine: Engine) {
  requests = []
  return engine.sync(owner, 'code')
}

async function issueRows(engine: Engine, mode: WriteMode) {
  const where = mode === 'append_history' ? ' where _active' : ''
  const rows = await duckdbOf(engine).rows<{
    repository: string
    number: number
    title: string
    _deleted: boolean
  }>(
    `select repository, number::int as number, title, _deleted from code.issue${where} order by repository, number`,
  )
  return rows.map((row) => `${row.repository}#${row.number} ${row.title}${row._deleted ? ' (deleted)' : ''}`)
}

async function labelRows(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ repository: string; number: number; value: string }>(
    `select issue_repository as repository, issue_number::int as number, value from code.issue_label
     order by repository, number, value`,
  )
  return rows.map((row) => `${row.repository}#${row.number} ${row.value}`)
}

const keptModes: { mode: WriteMode; incremental: boolean }[] = [
  { mode: 'merge', incremental: true },
  { mode: 'merge', incremental: false },
  { mode: 'append', incremental: true },
  { mode: 'append_history', incremental: true },
]

describe('a removed partition', () => {
  for (const { mode, incremental } of keptModes) {
    const read = incremental ? 'incremental' : 'snapshot'
    test(`its rows are marked deleted at the next sync in ${mode} (${read})`, async () => {
      const engine = await openWith(incremental)
      await configure(engine, mode, ['acme/api', 'acme/web'])
      expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

      await configure(engine, mode, ['acme/api'])
      expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

      expect(await issueRows(engine, mode)).toEqual(['acme/api#1 api 1', 'acme/web#1 web 1 (deleted)'])
      if (mode === 'append_history') {
        const current = await duckdbOf(engine).rows<{ repository: string }>(
          `select repository from code.issue__current order by repository`,
        )
        expect(current.map((row) => row.repository)).toEqual(['acme/api'])
      }
      expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
    })
  }

  test('overwrite keeps only the latest read, as it always has', async () => {
    const engine = await openWith(false)
    await configure(engine, 'overwrite', ['acme/api', 'acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    await configure(engine, 'overwrite', ['acme/api'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    expect(await issueRows(engine, 'overwrite')).toEqual(['acme/api#1 api 1'])
  })

  test('a partition a response rule skipped keeps its rows while a removed one is marked', async () => {
    const engine = await openWith(true)
    await configure(engine, 'merge', ['acme/api', 'acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    delete issues['acme/api']
    await configure(engine, 'merge', ['acme/api'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    expect(await issueRows(engine, 'merge')).toEqual(['acme/api#1 api 1', 'acme/web#1 web 1 (deleted)'])
  })

  test('rows read before the stream had partitions are not a removed partition', async () => {
    const engine = await openWith(true)
    await engine.saveConnector(owner, spec(true, '/repos/acme/api/issues'))
    await configure(engine, 'merge', [])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    await engine.saveConnector(owner, spec(true))
    await configure(engine, 'merge', ['acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    expect(await issueRows(engine, 'merge')).toEqual(['acme/web#1 web 1', 'null#1 api 1'])
  })

  test('a read that fails marks nothing', async () => {
    const engine = await openWith(true)
    await configure(engine, 'merge', ['acme/api', 'acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    broken.add('acme/api')
    await configure(engine, 'merge', ['acme/api'])
    expect(await sync(engine)).toMatchObject({ status: 'failed' })

    expect(await issueRows(engine, 'merge')).toEqual(['acme/api#1 api 1', 'acme/web#1 web 1'])
  })

  test('one that comes back is read from the start and its rows are undeleted', async () => {
    const engine = await openWith(true)
    await configure(engine, 'merge', ['acme/api', 'acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })
    await configure(engine, 'merge', ['acme/api'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    await configure(engine, 'merge', ['acme/api', 'acme/web'])
    expect(await sync(engine)).toMatchObject({ status: 'succeeded' })

    expect(requests).toEqual([
      `/repos/acme/api/issues?since=${encodeURIComponent(day(1))}`,
      '/repos/acme/web/issues',
    ])
    expect(await issueRows(engine, 'merge')).toEqual(['acme/api#1 api 1', 'acme/web#1 web 1'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/web#1 ui'])
  })
})
