import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WriteMode } from '../shared/types.ts'
import type { Engine } from '../engine.ts'
import {
  cleanup,
  closeTestEngine,
  duckdbOf,
  fingerprints,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  streamRecordsOf,
} from '../testing/harness.ts'
import { deriveWarehouseKey, readKeyFile } from '../workspace/secrets.ts'

const MAIN = join(import.meta.dir, '..', 'startup', 'main.ts')
const UNROUTABLE = 'http://203.0.113.1'
const PAGE_SIZE = 900
const PAD = 10_000
const LOCAL = '127.0.0.1,localhost'
const HOLD_WAIT_MS = 40_000

interface ApiRecord {
  id: number
  updated: number
  pad: string
}

let records: ApiRecord[] = []
let hold: { page: number; reached: ReturnType<typeof Promise.withResolvers<void>> } | undefined

let api: ReturnType<typeof Bun.serve>

function serveCrashApi() {
  const proxyEnv = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }
  beforeAll(() => {
    Object.assign(process.env, { NO_PROXY: LOCAL, no_proxy: LOCAL })
    api = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname !== '/items') return new Response('not found', { status: 404 })
        const sinceParam = url.searchParams.get('since')
        const since = sinceParam === null ? -1 : Date.parse(sinceParam) / 1000
        const page = Number(url.searchParams.get('page'))
        const size = Number(url.searchParams.get('per_page'))
        if (hold?.page === page) {
          hold.reached.resolve()
          return new Promise<Response>(() => {})
        }
        const matching = records.filter((record) => record.updated > since)
        return Response.json(matching.slice((page - 1) * size, page * size))
      },
    })
  })
  afterAll(async () => {
    for (const [name, value] of Object.entries(proxyEnv)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    await api.stop(true)
  })
}

const recordsFrom = (from: number, count: number, pad: string) =>
  Array.from({ length: count }, (_, i) => ({ id: from + i, updated: from + i, pad }))

const FIRST = 10
const SECOND = 4 * PAGE_SIZE + 800
const HELD_PAGE = 5
const TOTAL = FIRST + SECOND

function connectorSpec(baseUrl: string) {
  return {
    id: 'crashapi',
    name: 'Crash API',
    hosts: ['127.0.0.1', '203.0.113.1'],
    baseUrl,
    config: [],
    streams: [
      {
        name: 'items',
        path: '/items',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated: { type: 'integer' }, pad: { type: 'string' } },
        },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: PAGE_SIZE },
        incremental: { cursorField: 'updated', param: 'since', order: 'asc' },
      },
    ],
  }
}

interface Crashed {
  engine: Engine
  log: string
  stageTables: string[]
  reopenCopy: () => Promise<Engine>
}

async function prepareWorkspace(mode: WriteMode) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-crash-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'workspace')
  const copy = join(dir, 'copy')
  const keyPath = join(dir, 'secrets.key')
  const { key } = await readKeyFile(keyPath)
  await mkdir(join(root, 'sources'), { recursive: true })
  await mkdir(join(root, 'connectors', 'crashapi'), { recursive: true })
  const source = {
    id: 'crash',
    name: 'Crash',
    connector: 'crashapi',
    config: {},
    streams: { items: { mode } },
  }
  await writeFile(join(root, 'sources', 'crash.json'), JSON.stringify(source))
  return { root, copy, keyPath, duckdb: { encryptionKey: deriveWarehouseKey(key) } }
}

const pointConnectorAt = (root: string, baseUrl: string) =>
  writeFile(join(root, 'connectors', 'crashapi', 'connector.json'), JSON.stringify(connectorSpec(baseUrl)))

async function spawnEngine(root: string, keyPath: string) {
  const proxy = `http://127.0.0.1:${api.port}`
  const child = Bun.spawn(
    [
      process.execPath,
      MAIN,
      '--workspace',
      root,
      '--port',
      '0',
      '--token',
      't',
      '--secrets-key-file',
      keyPath,
      '--exit-with-parent',
    ],
    {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, HTTP_PROXY: proxy, http_proxy: proxy, NO_PROXY: LOCAL, no_proxy: LOCAL },
    },
  )
  onCleanup(() => child.kill('SIGKILL'))
  const log = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  let text = ''
  while (!text.includes('\n')) {
    const { value, done } = await reader.read()
    if (done) throw new Error(`The engine exited before it was ready: ${await log}`)
    text += new TextDecoder().decode(value)
  }
  reader.releaseLock()
  const line = text.split('\n')[0]!
  expect(line).toStartWith('ETLO_READY ')
  const { url } = JSON.parse(line.slice('ETLO_READY '.length)) as { url: string }
  return { child, url, log }
}

async function crashMidSync(mode: WriteMode): Promise<Crashed> {
  const { root, copy, keyPath, duckdb } = await prepareWorkspace(mode)
  records = recordsFrom(0, FIRST, 'first')
  await pointConnectorAt(root, `http://127.0.0.1:${api.port}`)
  const first = await openTestEngine({ root, duckdb, allowPrivateNetwork: true })
  expect(await first.sync(owner, 'crash')).toMatchObject({ status: 'succeeded', records: FIRST })
  await closeTestEngine(first)

  records = [...records, ...recordsFrom(FIRST, SECOND, 'x'.repeat(PAD))]
  hold = { page: HELD_PAGE, reached: Promise.withResolvers<void>() }
  await pointConnectorAt(root, UNROUTABLE)
  const { child, url, log } = await spawnEngine(root, keyPath)
  const started = await fetch(`${url}/api/sources/crash/sync`, {
    method: 'POST',
    headers: { authorization: 'Bearer t' },
  })
  expect(started.status).toBe(202)
  const ending = await Promise.race([
    hold.reached.promise.then(() => 'held' as const),
    child.exited.then(() => 'exited' as const),
    Bun.sleep(HOLD_WAIT_MS).then(() => 'waited' as const),
  ])
  hold = undefined
  if (ending !== 'held') {
    child.kill('SIGKILL')
    const stderr = await log
    const what = ending === 'exited' ? 'exited before asking' : `had not asked after ${HOLD_WAIT_MS / 1000} s`
    throw new Error(
      `The engine ${what} for page ${HELD_PAGE}, so the sync never got that far. Its stderr:\n${stderr}`,
    )
  }
  child.kill('SIGKILL')
  await child.exited
  expect(child.signalCode).toBe('SIGKILL')

  await pointConnectorAt(root, `http://127.0.0.1:${api.port}`)
  await cp(root, copy, { recursive: true })
  const engine = await openTestEngine({ root, duckdb, allowPrivateNetwork: true })
  const stageTables = await stageTablesOf(engine)
  const stderr = await log
  const reopenCopy = () => openTestEngine({ root: copy, duckdb, allowPrivateNetwork: true })
  return { engine, log: stderr, stageTables, reopenCopy }
}

async function stageTablesOf(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ name: string }>(
    `select table_name as name from duckdb_tables() where schema_name = '_sync_stage'`,
  )
  return rows.map((row) => row.name)
}

async function idCounts(engine: Engine) {
  return duckdbOf(engine).rows<{ id: number; n: number }>(
    `select id::int as id, count(*)::int as n from crash.items group by id order by id`,
  )
}

const once = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => ({ id: from + i, n: 1 }))

async function savedCursor(engine: Engine) {
  const [row] = await duckdbOf(engine).rows<{ state: string }>(
    `select state from _sync.stream_state where source_id = 'crash' and stream = 'items'`,
  )
  if (!row) return undefined
  const state = JSON.parse(row.state) as { partitions: Record<string, { cursor: number }> }
  return state.partitions['{}']?.cursor
}

export function killedMidSync(mode: WriteMode) {
  serveCrashApi()
  describe(`killed mid-sync in ${mode} mode`, () => {
    const incremental = mode !== 'overwrite'
    let crashed: Crashed
    beforeAll(async () => {
      crashed = await crashMidSync(mode)
    }, 60_000)
    afterAll(cleanup)

    test('the killed stream left no stage table behind', () => {
      expect(crashed.stageTables).toEqual([])
    })

    test('reopens with exactly the committed records', async () => {
      const { engine } = crashed
      const cursor = await savedCursor(engine)
      if (!incremental) {
        expect(cursor).toBeUndefined()
        expect(await idCounts(engine)).toEqual(once(0, FIRST))
        return
      }
      expect(cursor).toBeDefined()
      const committedThrough = cursor! + 1
      expect((committedThrough - FIRST + 1) % PAGE_SIZE).toBe(0)
      expect(committedThrough).toBeGreaterThanOrEqual(FIRST + 2 * PAGE_SIZE - 1)
      expect(committedThrough).toBeLessThanOrEqual(FIRST + 4 * PAGE_SIZE - 1)
      expect(await idCounts(engine)).toEqual(once(0, committedThrough + 1))
      const [first] = await duckdbOf(engine).rows<{ n: number }>(
        `select count(*)::int as n from crash.items where pad = 'first'`,
      )
      expect(first!.n).toBe(FIRST)
    })

    test('records the cut-off run as interrupted, after the success before it, stopped in its stream', async () => {
      const run = metaOf(crashed.engine)
        .syncRuns.latestRuns()
        .find((r) => r.sourceId === 'crash')
      expect(run).toMatchObject({ status: 'interrupted', error: null })
      const [items] = await streamRecordsOf(crashed.engine).of('crash')
      expect(items?.lastSucceededAt).not.toBeNull()
      expect(run!.streams).toEqual([{ stream: 'items', status: 'stopped', records: 0, pages: 0, seconds: 0 }])
    })

    test('reopening re-checks the tables of a source whose run it marks interrupted, so the recorded revision matches the table', async () => {
      const { recorded, current } = await fingerprints(crashed.engine, 'crash', 'items')
      expect(recorded).toBe(current)
      if (mode !== 'append_history') return
      const view = await fingerprints(crashed.engine, 'crash', 'items__current')
      expect(view.recorded).toBe(view.current)
    })

    test('a resumed sync ends with every record exactly once', async () => {
      const engine = await crashed.reopenCopy()
      const outcome = await engine.sync(owner, 'crash')
      expect([outcome.status, outcome.error]).toEqual(['succeeded', undefined])
      expect(outcome.changedTables).toContain('crash.items')
      expect(await idCounts(engine)).toEqual(once(0, TOTAL))
      expect(await stageTablesOf(engine)).toEqual([])
      const { recorded, current } = await fingerprints(engine, 'crash', 'items')
      expect(recorded).toBe(current)
    }, 30_000)
  })
}
