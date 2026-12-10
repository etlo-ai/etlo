import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELETED_FIELD, type Connector, type ReadMessage, type SourceReadMessage } from '@etlo/connector-sdk'
import type { DuckDB } from '../../db/duckdb.ts'
import type { Engine } from '../../engine.ts'
import type { DeleteHandling, WriteMode } from '../../shared/types.ts'
import { assertEngineConsistency } from '../consistency.ts'
import { VirtualClock } from './clock.ts'
import { PRNG } from './prng.ts'
import { DST_OWNER, openDstEngine } from './runtime.ts'

const duckdbOf = (engine: Engine) => engine['db'] as DuckDB

interface DriftRow {
  id: number
  updated_at: string
  event_date: string
  payload: Record<string, unknown>
}

function startEvolveServer(rows: DriftRow[], shouldCrash: () => boolean) {
  return Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const page = Number(url.searchParams.get('page') ?? '1')
      const size = Number(url.searchParams.get('per_page') ?? '3')
      if (shouldCrash() && page === 2) return new Response('{"truncated', { status: 200 })
      const since = url.searchParams.get('since')
      const sinceMs = since ? Date.parse(since) : -Infinity
      const matching = rows
        .filter((r) => Date.parse(r.updated_at) >= sinceMs)
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id)
      const slice = matching.slice((page - 1) * size, page * size).map((r) => ({
        id: r.id,
        updated_at: r.updated_at,
        event_date: r.event_date,
        ...r.payload,
      }))
      return Response.json(slice)
    },
  })
}

async function writeEvolveWorkspace(root: string, port: number, modes: readonly WriteMode[]) {
  await mkdir(join(root, 'connectors', 'ev_http'), { recursive: true })
  await mkdir(join(root, 'sources'), { recursive: true })
  await writeFile(
    join(root, 'connectors', 'ev_http', 'connector.json'),
    JSON.stringify({
      id: 'ev_http',
      name: 'Evolve All Modes',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${port}`,
      config: [],
      streams: modes.map((mode) => ({
        name: `ev_${mode}`,
        path: `/ev_${mode}`,
        primaryKey: ['id'],
        schemaDrift: 'evolve',
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            updated_at: { type: 'string', format: 'date-time' },
            event_date: { type: 'string', format: 'date' },
          },
        },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 3 },
        ...(mode !== 'overwrite'
          ? { incremental: { cursorField: 'updated_at', param: 'since', order: 'asc', lookbackSeconds: 0 } }
          : {}),
      })),
    }),
  )
  await writeFile(
    join(root, 'sources', 'ev_src.json'),
    JSON.stringify({
      id: 'ev_src',
      name: 'Evolve Src',
      connector: 'ev_http',
      config: {},
      streams: Object.fromEntries(modes.map((mode) => [`ev_${mode}`, { mode }])),
    }),
  )
}

function appendEvolvePhaseRows(rows: DriftRow[], phase: 0 | 1 | 2 | 3) {
  const startId = phase * 4 + 1
  for (let i = startId; i < startId + 4; i++) {
    const updated_at = new Date(Date.UTC(2026, 0, 1, phase, i)).toISOString()
    const event_date = `2026-01-0${(i % 3) + 1}`
    if (phase === 0) {
      rows.push({
        id: i,
        updated_at,
        event_date,
        payload: { x: i * 10, flag: i % 2 === 0, d: '2026-01-01', m: null },
      })
    } else if (phase === 1) {
      rows.push({
        id: i,
        updated_at,
        event_date,
        payload: { x: i + 0.5, flag: true, d: '2026-01-02T12:00:00Z', m: i, col_new: `n${i}` },
      })
    } else if (phase === 2) {
      rows.push({
        id: i,
        updated_at,
        event_date,
        payload: {
          x: `str-${i}`,
          flag: `yes-${i}`,
          d: `not-a-date-${i}`,
          m: { nested: i, list: [1, 2] },
          _synced_at: 'evil',
          _deleted: 'evil',
          _valid_from: 'evil',
          _valid_to: 'evil',
          _active: 'evil',
          _extra: { inner: i },
        },
      })
    } else {
      rows.push({ id: i, updated_at, event_date, payload: { x: { json_now: i }, flag: false } })
    }
  }
}

export async function scenarioSchemaDriftAllModes(seed: number): Promise<void> {
  const rng = new PRNG(seed)
  const clock = new VirtualClock()
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-drift-s${seed}-`))
  const rows: DriftRow[] = []
  let crashOnPage2 = false
  const server = startEvolveServer(rows, () => crashOnPage2)
  const modes: WriteMode[] = ['merge', 'overwrite', 'append', 'append_history']
  let engine: Engine | undefined

  try {
    await writeEvolveWorkspace(root, server.port ?? 0, modes)
    appendEvolvePhaseRows(rows, 0)
    engine = await openDstEngine({ root, builtins: [], clock })

    const r0 = await engine.sync(DST_OWNER, 'ev_src')
    if (r0.status !== 'succeeded') throw new Error(`Phase 0 sync failed: ${r0.status} ${r0.error}`)

    await engine.saveModel(DST_OWNER, 'ev_star_inc', 'select * from ev_src.ev_merge', {
      partitionBy: 'event_date',
      checks: [{ id: 'ev_pk', kind: 'unique', columns: ['id'], onFail: 'block' }],
    })
    await engine.saveModel(DST_OWNER, 'ev_hist_view', 'select id, x from ev_src.ev_append_history__current')

    for (const phase of [1, 2] as const) {
      appendEvolvePhaseRows(rows, phase)
      crashOnPage2 = rng.bool(0.8)
      await engine.sync(DST_OWNER, 'ev_src')
      await engine.close()
      engine = await openDstEngine({ root, builtins: [], clock })
      crashOnPage2 = false
      const rec = await engine.sync(DST_OWNER, 'ev_src')
      if (rec.status !== 'succeeded') {
        throw new Error(`Phase ${phase} recovery failed: ${rec.status} ${rec.error}`)
      }
    }

    appendEvolvePhaseRows(rows, 3)
    const r3 = await engine.sync(DST_OWNER, 'ev_src')
    if (r3.status !== 'succeeded') throw new Error(`Phase 3 sync failed: ${r3.status} ${r3.error}`)

    await assertEvolveAllModesResults(engine, modes)
  } finally {
    await engine?.close().catch(() => {})
    await server.stop(true).catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function assertEvolveAllModesResults(engine: Engine, modes: readonly WriteMode[]) {
  const db = duckdbOf(engine)
  for (const mode of modes) {
    const tbl = mode === 'append_history' ? `ev_${mode}__current` : `ev_${mode}`
    await assertRowCount(db, `select count(distinct id)::int as n from ev_src.${tbl}`, 16, `ev_src.${tbl}`)
  }
  await assertRowCount(db, 'select count(*)::int as n from models.ev_star_inc', 16, 'models.ev_star_inc')
  await assertRowCount(db, 'select count(*)::int as n from models.ev_hist_view', 16, 'models.ev_hist_view')
  await assertEngineConsistency(engine)
}

async function assertRowCount(db: DuckDB, sql: string, expected: number, label: string) {
  const [row] = await db.rows<{ n: number }>(sql)
  if (row?.n !== expected) throw new Error(`${label} has ${row?.n} rows, expected ${expected}`)
}

interface SwitchItem {
  id: number
  updated_at: string
  val: number
  deleted: boolean
}

function createSwitchConnector(items: Map<number, SwitchItem>, shouldCrash: () => boolean): Connector {
  return {
    id: 'sw_conn',
    name: 'Switch Connector',
    version: '1.0.0',
    description: 'Mode switch DST',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'things',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', updated_at: 'TIMESTAMP', val: 'BIGINT' },
          syncMode: 'incremental',
          cursorField: 'updated_at',
        },
      ]
    },
    async *read(_ctx, request): AsyncIterable<ReadMessage> {
      const saved = request.state as { cursor?: string } | undefined
      const sinceMs = saved?.cursor ? Date.parse(saved.cursor) : -Infinity
      const list = [...items.values()]
        .filter((r) => (request.overwrite ? !r.deleted : Date.parse(r.updated_at) >= sinceMs))
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id)
      const mid = Math.max(1, Math.floor(list.length / 2))
      const pages = [list.slice(0, mid), list.slice(mid)]
      for (const [index, page] of pages.entries()) {
        if (page.length === 0) continue
        yield {
          type: 'records',
          records: page.map((r) => ({
            id: r.id,
            updated_at: r.updated_at,
            val: r.val,
            ...(r.deleted && !request.overwrite ? { [DELETED_FIELD]: true } : {}),
          })),
        }
        const last = page.at(-1)
        if (last) {
          yield {
            type: 'checkpoint',
            state: { cursor: last.updated_at },
            ...(index === 0 ? { resumable: true as const } : {}),
          }
        }
        if (index === 0 && shouldCrash()) throw new Error('Simulated crash mid-mode-switch rebuild')
      }
    },
  }
}

async function verifyModeSwitchRows(
  engine: Engine,
  mode: WriteMode,
  deletes: DeleteHandling | undefined,
  expectedLive: number,
) {
  const db = duckdbOf(engine)
  const sql =
    mode === 'append_history'
      ? 'select id::int as id from sw_src.things__current'
      : mode === 'merge' && deletes === 'mark'
        ? 'select id::int as id from sw_src.things where coalesce(_deleted, false) = false'
        : 'select id::int as id from sw_src.things'
  const rows = await db.rows<{ id: number }>(sql)
  if (rows.length !== expectedLive) {
    throw new Error(
      `after switch to ${mode}/${deletes ?? 'default'}, rows=${rows.length}, expected ${expectedLive}`,
    )
  }
  await assertEngineConsistency(engine)
}

export async function scenarioModeSwitches(seed: number): Promise<void> {
  const rng = new PRNG(seed)
  const clock = new VirtualClock()
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-switch-s${seed}-`))
  const items = new Map<number, SwitchItem>()
  for (let i = 1; i <= 8; i++) {
    items.set(i, {
      id: i,
      updated_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      val: i * 10,
      deleted: false,
    })
  }
  let crashMid = false
  const connector = createSwitchConnector(items, () => crashMid)

  const writeSource = (mode: WriteMode, deletes?: DeleteHandling) =>
    writeFile(
      join(root, 'sources', 'sw_src.json'),
      JSON.stringify({
        id: 'sw_src',
        name: 'Switch Source',
        connector: 'sw_conn',
        config: {},
        streams: { things: { mode, ...(deletes ? { deletes } : {}) } },
      }),
    )

  let engine: Engine | undefined
  try {
    await mkdir(join(root, 'sources'), { recursive: true })
    await writeSource('merge', 'mark')
    engine = await openDstEngine({ root, builtins: [connector], clock })
    const init = await engine.sync(DST_OWNER, 'sw_src')
    if (init.status !== 'succeeded') throw new Error(`init failed: ${init.error}`)

    const deletedItem = items.get(2)
    if (deletedItem) {
      deletedItem.deleted = true
      deletedItem.updated_at = new Date(Date.UTC(2026, 0, 1, 1, 0)).toISOString()
    }
    const delRes = await engine.sync(DST_OWNER, 'sw_src')
    if (delRes.status !== 'succeeded') throw new Error(`delete mark failed: ${delRes.error}`)

    const transitions: [WriteMode, DeleteHandling | undefined][] = rng.shuffle([
      ['merge', 'remove'],
      ['append_history', undefined],
      ['overwrite', undefined],
      ['merge', 'mark'],
    ])

    let tickHour = 2
    for (const [mode, deletes] of transitions) {
      await writeSource(mode, deletes)
      const id = items.size + 1
      items.set(id, {
        id,
        updated_at: new Date(Date.UTC(2026, 0, 1, tickHour++, 0)).toISOString(),
        val: id * 10,
        deleted: false,
      })

      crashMid = true
      await engine.sync(DST_OWNER, 'sw_src')
      await engine.close()
      engine = await openDstEngine({ root, builtins: [connector], clock })

      crashMid = false
      const res = await engine.sync(DST_OWNER, 'sw_src')
      if (res.status !== 'succeeded') throw new Error(`switch to ${mode}/${deletes} failed: ${res.error}`)

      const liveCount = [...items.values()].filter((item) => !item.deleted).length
      await verifyModeSwitchRows(engine, mode, deletes, liveCount)
    }
  } finally {
    await engine?.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

function createSourceSyncSnapshotConnector(
  tblA: Map<number, { id: number; v: number }>,
  tblB: Map<number, { id: number; v: number }>,
  shouldCrash: () => boolean,
): Connector {
  return {
    id: 'ss_snap',
    name: 'SourceSync Snapshot',
    version: '1.0.0',
    description: 'SourceSync snapshot DST',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        { name: 'a', primaryKey: ['id'], columns: { id: 'BIGINT', v: 'BIGINT' }, syncMode: 'incremental' },
        { name: 'b', primaryKey: ['id'], columns: { id: 'BIGINT', v: 'BIGINT' }, syncMode: 'incremental' },
      ]
    },
    async *read() {
      throw new Error('use sourceRead')
    },
    sourceRead: {
      chosenBy: { key: 'mode', value: 'cdc' },
      databaseBy: [],
      async ready() {
        return { ready: true, lacks: [], statements: [] }
      },
      async cleanUp() {
        return []
      },
      async *read(_ctx, request): AsyncIterable<SourceReadMessage> {
        const { after, from } = parseSnapshotResumeState(request.state)
        yield { type: 'snapshot', stream: 'a', from }
        yield { type: 'snapshot', stream: 'b', from }

        const listA = [...tblA.values()].filter((r) => r.id > after).sort((x, y) => x.id - y.id)
        const listB = [...tblB.values()].filter((r) => r.id > after).sort((x, y) => x.id - y.id)

        const p1A = listA.slice(0, 3)
        const lastP1 = p1A.at(-1)
        if (lastP1) {
          yield { type: 'records', stream: 'a', records: p1A }
          yield { type: 'records', stream: 'b', records: listB.slice(0, 3) }
          yield { type: 'checkpoint', state: { snapAfterId: lastP1.id, doneSnap: false } }
          if (shouldCrash()) throw new Error('Simulated SourceSync crash mid-snapshot')
        }
        const p2A = listA.slice(3)
        if (p2A.length > 0) {
          yield { type: 'records', stream: 'a', records: p2A }
          yield { type: 'records', stream: 'b', records: listB.slice(3) }
        }
        yield { type: 'snapshot-end', stream: 'a' }
        yield { type: 'snapshot-end', stream: 'b' }
        yield { type: 'checkpoint', state: { snapAfterId: 0, doneSnap: true } }
      },
    },
  }
}

function parseSnapshotResumeState(state: unknown): { after: number; from: 'start' | 'checkpoint' } {
  const saved = state as { snapAfterId?: number; doneSnap?: boolean } | undefined
  if (!saved || saved.doneSnap) return { after: 0, from: 'start' }
  const after = saved.snapAfterId ?? 0
  return { after, from: after > 0 ? 'checkpoint' : 'start' }
}

export async function scenarioSourceSyncCrashResume(seed: number): Promise<void> {
  const clock = new VirtualClock()
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-ss-s${seed}-`))
  const tblA = new Map<number, { id: number; v: number }>()
  const tblB = new Map<number, { id: number; v: number }>()
  for (let i = 1; i <= 8; i++) {
    tblA.set(i, { id: i, v: i })
    tblB.set(i, { id: i, v: i * 10 })
  }
  let crashMidSnap = false
  const connector = createSourceSyncSnapshotConnector(tblA, tblB, () => crashMidSnap)

  let engine: Engine | undefined
  try {
    await mkdir(join(root, 'sources'), { recursive: true })
    await writeFile(
      join(root, 'sources', 'ss_src.json'),
      JSON.stringify({
        id: 'ss_src',
        name: 'SS Src',
        connector: 'ss_snap',
        config: { mode: 'cdc' },
        streams: {
          a: { mode: 'merge', deletes: 'remove' },
          b: { mode: 'merge', deletes: 'mark' },
        },
      }),
    )

    engine = await openDstEngine({ root, builtins: [connector], clock })
    const r0 = await engine.sync(DST_OWNER, 'ss_src')
    if (r0.status !== 'succeeded') throw new Error(`ss init failed: ${r0.error}`)

    for (const deletedId of [2, 7]) {
      tblA.delete(deletedId)
      tblB.delete(deletedId)
    }
    crashMidSnap = true
    await engine.sync(DST_OWNER, 'ss_src')
    await engine.close()
    engine = await openDstEngine({ root, builtins: [connector], clock })

    crashMidSnap = false
    const r1 = await engine.sync(DST_OWNER, 'ss_src')
    if (r1.status !== 'succeeded') throw new Error(`ss resume failed: ${r1.error}`)

    await assertSourceSyncResults(
      engine,
      [...tblA.keys()].sort((a, b) => a - b),
    )
  } finally {
    await engine?.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function assertSourceSyncResults(engine: Engine, expIds: number[]) {
  const db = duckdbOf(engine)
  const aRows = await db.rows<{ id: number }>('select id::int as id from ss_src.a order by id')
  const bLive = await db.rows<{ id: number }>(
    'select id::int as id from ss_src.b where _deleted = false order by id',
  )
  const bDel = await db.rows<{ id: number }>(
    'select id::int as id from ss_src.b where _deleted = true order by id',
  )
  if (JSON.stringify(aRows.map((r) => r.id)) !== JSON.stringify(expIds)) {
    throw new Error(
      `ss_src.a mismatch: got=${JSON.stringify(aRows.map((r) => r.id))} exp=${JSON.stringify(expIds)}`,
    )
  }
  if (JSON.stringify(bLive.map((r) => r.id)) !== JSON.stringify(expIds)) {
    throw new Error(
      `ss_src.b live mismatch: got=${JSON.stringify(bLive.map((r) => r.id))} exp=${JSON.stringify(expIds)}`,
    )
  }
  if (JSON.stringify(bDel.map((r) => r.id)) !== JSON.stringify([2, 7])) {
    throw new Error(`ss_src.b deleted mismatch: got=${JSON.stringify(bDel.map((r) => r.id))} exp=[2,7]`)
  }
  await assertEngineConsistency(engine)
}
