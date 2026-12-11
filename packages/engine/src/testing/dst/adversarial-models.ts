import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DELETED_FIELD, type Connector, type ReadMessage } from '@etlo/connector-sdk'
import type { DuckDB } from '../../db/duckdb.ts'
import type { Engine } from '../../engine.ts'
import { FailpointTriggeredError, type FailpointName } from '../../shared/failpoints.ts'
import type { DeleteHandling } from '../../shared/types.ts'
import { assertEngineConsistency } from '../consistency.ts'
import { VirtualClock } from './clock.ts'
import { PRNG } from './prng.ts'
import { DST_OWNER, openDstEngine } from './runtime.ts'

const duckdbOf = (engine: Engine) => engine['db'] as DuckDB

interface IncOrderRow {
  id: number
  updated_at: string
  order_date: string | null
  amount: number
  unread_note: string
  deleted: boolean
  keyOnlyTombstone?: boolean
}

function createIncConnector(rows: Map<number, IncOrderRow>): Connector {
  return {
    id: 'inc_conn',
    name: 'Inc Model Conn',
    version: '1.0.0',
    description: 'Incremental model edge cases DST',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'orders',
          primaryKey: ['id'],
          columns: {
            id: 'BIGINT',
            updated_at: 'TIMESTAMP',
            order_date: 'DATE',
            amount: 'BIGINT',
            unread_note: 'VARCHAR',
          },
          syncMode: 'incremental',
          cursorField: 'updated_at',
        },
      ]
    },
    async *read(_ctx, request): AsyncIterable<ReadMessage> {
      const saved = request.state as { cursor?: string } | undefined
      const sinceMs = saved?.cursor ? Date.parse(saved.cursor) : -Infinity
      const matching = [...rows.values()]
        .filter((r) => Date.parse(r.updated_at) > sinceMs)
        .sort((a, b) => Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id)
      const last = matching.at(-1)
      if (!last) return
      yield {
        type: 'records',
        records: matching.map((r) =>
          r.deleted && r.keyOnlyTombstone
            ? { id: r.id, [DELETED_FIELD]: true }
            : {
                id: r.id,
                updated_at: r.updated_at,
                order_date: r.order_date,
                amount: r.amount,
                unread_note: r.unread_note,
                ...(r.deleted ? { [DELETED_FIELD]: true } : {}),
              },
        ),
      }
      yield { type: 'checkpoint', state: { cursor: last.updated_at } }
    },
  }
}

function expectedIncDaily(rows: Map<number, IncOrderRow>) {
  const byDate = new Map<string, { order_date: string; total: number; cnt: number }>()
  for (const r of rows.values()) {
    if (r.deleted || r.order_date === null) continue
    const cur = byDate.get(r.order_date) ?? { order_date: r.order_date, total: 0, cnt: 0 }
    cur.total += r.amount
    cur.cnt++
    byDate.set(r.order_date, cur)
  }
  return [...byDate.values()].sort((a, b) => a.order_date.localeCompare(b.order_date))
}

async function readIncDaily(engine: Engine) {
  const raw = await duckdbOf(engine).rows<{ order_date: unknown; total: number; cnt: number }>(
    'select order_date, total::int as total, cnt::int as cnt from models.inc_daily order by order_date',
  )
  return raw.map((r) => ({ order_date: String(r.order_date).slice(0, 10), total: r.total, cnt: r.cnt }))
}

async function verifyIncModels(
  engine: Engine,
  rows: Map<number, IncOrderRow>,
  deletesMode: DeleteHandling,
  step: string,
) {
  const exp = expectedIncDaily(rows)
  const got1 = await readIncDaily(engine)
  if (JSON.stringify(got1) !== JSON.stringify(exp)) {
    throw new Error(
      `[${step}] models.inc_daily mismatch (deletes=${deletesMode}): got=${JSON.stringify(got1)} exp=${JSON.stringify(exp)}`,
    )
  }
  const got2 = (
    await duckdbOf(engine).rows<{ order_date: unknown; doubled: number }>(
      'select order_date, doubled::int as doubled from models.inc_daily_child order by order_date',
    )
  ).map((r) => ({ order_date: String(r.order_date).slice(0, 10), doubled: r.doubled }))
  const exp2 = exp.map((e) => ({ order_date: e.order_date, doubled: e.total * 2 }))
  if (JSON.stringify(got2) !== JSON.stringify(exp2)) {
    throw new Error(
      `[${step}] models.inc_daily_child mismatch: got=${JSON.stringify(got2)} exp=${JSON.stringify(exp2)}`,
    )
  }
  await assertEngineConsistency(engine)
}

function updateRow(rows: Map<number, IncOrderRow>, id: number, patch: Partial<IncOrderRow>) {
  const existing = rows.get(id)
  if (!existing) throw new Error(`Missing test row ${id}`)
  Object.assign(existing, patch)
}

export async function scenarioWapIncrementalRestart(seed: number): Promise<void> {
  const rng = new PRNG(seed)
  const clock = new VirtualClock()
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-wap-s${seed}-`))
  const rows = new Map<number, IncOrderRow>([
    [
      1,
      {
        id: 1,
        updated_at: '2026-02-01T00:01:00Z',
        order_date: '2026-01-01',
        amount: 100,
        unread_note: 'a',
        deleted: false,
      },
    ],
    [
      2,
      {
        id: 2,
        updated_at: '2026-02-01T00:02:00Z',
        order_date: '2026-01-02',
        amount: 200,
        unread_note: 'b',
        deleted: false,
      },
    ],
    [
      3,
      {
        id: 3,
        updated_at: '2026-02-01T00:03:00Z',
        order_date: '2026-01-03',
        amount: 300,
        unread_note: 'c',
        deleted: false,
      },
    ],
  ])
  const deletesMode: DeleteHandling = rng.pick(['remove', 'mark'])
  const connector = createIncConnector(rows)

  let engine: Engine | undefined
  try {
    await mkdir(join(root, 'sources'), { recursive: true })
    await writeFile(
      join(root, 'sources', 'inc_src.json'),
      JSON.stringify({
        id: 'inc_src',
        name: 'Inc Src',
        connector: 'inc_conn',
        config: {},
        streams: { orders: { mode: 'merge', deletes: deletesMode } },
      }),
    )

    engine = await openDstEngine({ root, builtins: [connector], clock })
    await engine.sync(DST_OWNER, 'inc_src')
    await createIncModels(engine, deletesMode)
    await verifyIncModels(engine, rows, deletesMode, 'step0_init')

    updateRow(rows, 1, { unread_note: 'changed-only-unread', updated_at: '2026-02-01T00:05:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    await verifyIncModels(engine, rows, deletesMode, 'step1_unread_col_only')

    updateRow(rows, 3, { deleted: true, keyOnlyTombstone: true, updated_at: '2026-02-01T00:06:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    await verifyIncModels(engine, rows, deletesMode, 'step2_key_only_tombstone')

    rows.set(4, {
      id: 4,
      updated_at: '2026-02-01T00:07:00Z',
      order_date: null,
      amount: 400,
      unread_note: 'n',
      deleted: false,
    })
    await engine.sync(DST_OWNER, 'inc_src')
    updateRow(rows, 4, { order_date: '2026-01-04', updated_at: '2026-02-01T00:08:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    updateRow(rows, 4, { order_date: null, updated_at: '2026-02-01T00:09:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    await verifyIncModels(engine, rows, deletesMode, 'step3_null_date_transitions')

    const heldBeforePoison = expectedIncDaily(rows)
    updateRow(rows, 1, { amount: -500, updated_at: '2026-02-01T00:10:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    updateRow(rows, 2, { amount: 250, updated_at: '2026-02-01T00:11:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')

    await engine.close()
    engine = await openDstEngine({ root, builtins: [connector], clock })

    const gotPoisoned = await readIncDaily(engine)
    if (JSON.stringify(gotPoisoned) !== JSON.stringify(heldBeforePoison)) {
      throw new Error(
        `step4_poison_wap_breach: got=${JSON.stringify(gotPoisoned)} held=${JSON.stringify(heldBeforePoison)}`,
      )
    }

    updateRow(rows, 1, { amount: 150, updated_at: '2026-02-01T00:12:00Z' })
    await engine.sync(DST_OWNER, 'inc_src')
    await verifyIncModels(engine, rows, deletesMode, 'step5_healed_convergence')
  } finally {
    await engine?.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function createIncModels(engine: Engine, deletesMode: DeleteHandling) {
  const filter =
    deletesMode === 'mark'
      ? 'where coalesce(_deleted, false) = false and order_date is not null'
      : 'where order_date is not null'
  await engine.saveModel(
    DST_OWNER,
    'inc_daily',
    `select order_date, sum(amount)::int as total, count(*)::int as cnt from inc_src.orders ${filter} group by order_date`,
    {
      partitionBy: 'order_date',
      checks: [
        { id: 'u', kind: 'unique', columns: ['order_date'], onFail: 'block' },
        { id: 'pos', kind: 'sql', sql: 'select * from {{this}} where total < 0', onFail: 'block' },
      ],
    },
  )
  await engine.saveModel(
    DST_OWNER,
    'inc_daily_child',
    'select order_date, (total * 2)::int as doubled from models.inc_daily',
    {
      partitionBy: 'order_date',
      checks: [
        { id: 'c_pos', kind: 'sql', sql: 'select * from {{this}} where doubled < 0', onFail: 'block' },
      ],
    },
  )
}

export async function scenarioClockSkew(seed: number): Promise<void> {
  const clock = new VirtualClock('2026-03-01T00:00:00.000Z')
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-clock-s${seed}-`))
  const observedStates: unknown[] = []
  const connector: Connector = {
    id: 'clk_conn',
    name: 'Clock Connector',
    version: '1.0.0',
    description: 'Clock skew DST',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'ticks',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', updated_at: 'TIMESTAMP' },
          syncMode: 'incremental',
          cursorField: 'updated_at',
          snapshotEveryDays: 7,
        },
      ]
    },
    async *read(_ctx, request): AsyncIterable<ReadMessage> {
      observedStates.push(request.state)
      yield { type: 'records', records: [{ id: 1, updated_at: '2026-03-01T00:00:00.000Z' }] }
      yield { type: 'checkpoint', state: { cursor: '2026-03-01T00:00:00.000Z' } }
    },
  }

  let engine: Engine | undefined
  try {
    await mkdir(join(root, 'sources'), { recursive: true })
    await writeFile(
      join(root, 'sources', 'clk_src.json'),
      JSON.stringify({
        id: 'clk_src',
        name: 'Clock Src',
        connector: 'clk_conn',
        config: {},
        schedule: { everyMinutes: 15 },
        streams: { ticks: { mode: 'merge', deletes: 'mark' } },
      }),
    )

    engine = await openDstEngine({ root, builtins: [connector], clock })
    await engine.sync(DST_OWNER, 'clk_src')

    clock.jumpMs(10 * 60_000)
    const notDue = await engine.tick(DST_OWNER)
    if (notDue.started.length > 0) {
      throw new Error(`clk_src started early after 10m: ${notDue.started.join(',')}`)
    }

    clock.jumpMs(5 * 60_000)
    const due = await engine.tick(DST_OWNER)
    if (!due.started.includes('clk_src')) {
      throw new Error('clk_src was not started by engine.tick() after 15m')
    }
    const waitRes = await engine.sync(DST_OWNER, 'clk_src')
    if (waitRes.status !== 'succeeded') throw new Error(`scheduled sync failed: ${waitRes.status}`)
    if (observedStates[1] === undefined) throw new Error('expected incremental cursor on 2nd sync within 7d')

    clock.jumpMs(8 * 86_400_000)
    await engine.close()
    engine = await openDstEngine({ root, builtins: [connector], clock })
    const snapRes = await engine.sync(DST_OWNER, 'clk_src')
    if (snapRes.status !== 'succeeded') throw new Error(`snapshot sync failed: ${snapRes.status}`)
    if (observedStates[2] !== undefined) {
      throw new Error(
        `expected scheduled snapshot after +8d virtual clock jump, got state=${JSON.stringify(observedStates[2])}`,
      )
    }
    await assertEngineConsistency(engine)
  } finally {
    await engine?.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

export async function scenarioFailpointCrashMatrix(seed: number): Promise<void> {
  const clock = new VirtualClock()
  const root = await mkdtemp(join(tmpdir(), `etlo-dst-fp-s${seed}-`))
  let version = 1
  let armed: FailpointName | null = null
  const connector: Connector = {
    id: 'fp_matrix_conn',
    name: 'Failpoint Matrix Connector',
    version: '1.0.0',
    description: 'Failpoint crash matrix DST',
    hosts: [],
    configFields: [],
    async discover() {
      return [
        {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', val: 'BIGINT' },
          syncMode: 'incremental',
        },
      ]
    },
    async *read(_ctx, request): AsyncIterable<ReadMessage> {
      const saved = (request.state as { version?: number } | undefined)?.version ?? 0
      if (saved >= version) return
      yield {
        type: 'records',
        records: [
          { id: 1, val: version * 10 },
          { id: 2, val: version * 20 },
        ],
      }
      yield { type: 'checkpoint', state: { version } }
    },
  }

  let engine: Engine | undefined
  const reopen = () =>
    openDstEngine({
      root,
      builtins: [connector],
      clock,
      failpoints: (point, context) => {
        if (point === armed) throw new FailpointTriggeredError(point, context)
      },
    })

  try {
    await mkdir(join(root, 'sources'), { recursive: true })
    await writeFile(
      join(root, 'sources', 'fp_src.json'),
      JSON.stringify({
        id: 'fp_src',
        name: 'FP Src',
        connector: 'fp_matrix_conn',
        config: {},
        streams: { items: { mode: 'merge', deletes: 'remove' } },
      }),
    )

    engine = await reopen()
    const init = await engine.sync(DST_OWNER, 'fp_src')
    if (init.status !== 'succeeded') throw new Error(`failpoint matrix init failed: ${init.error}`)
    await engine.saveModel(DST_OWNER, 'fp_totals', 'select sum(val)::int as total from fp_src.items')

    const points: FailpointName[] = [
      'sync:after-stage-write',
      'sync:before-cursor-save',
      'sync:after-duckdb-commit-before-revision',
      'model:after-stage-write',
      'model:after-duckdb-publish-before-revision',
      'model:after-revision-before-meta-save',
    ]

    for (const point of points) {
      version++
      armed = point
      await engine.sync(DST_OWNER, 'fp_src')
      await engine.close()
      armed = null
      engine = await reopen()

      await verifyFailpointRecovery(engine, point, version, 'no-new-rows recovery')
      version++
      await verifyFailpointRecovery(engine, point, version, 'recovery')
    }
  } finally {
    await engine?.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

async function verifyFailpointRecovery(
  engine: Engine,
  point: FailpointName,
  expectedVersion: number,
  phase: string,
) {
  const rec = await engine.sync(DST_OWNER, 'fp_src')
  if (rec.status !== 'succeeded') {
    throw new Error(`${phase} after ${point} failed: ${rec.status} ${rec.error}`)
  }
  const [row] = await duckdbOf(engine).rows<{ total: number }>(
    'select total::int as total from models.fp_totals',
  )
  if (row?.total !== expectedVersion * 30) {
    throw new Error(
      `after ${phase} from ${point}, models.fp_totals=${row?.total}, expected ${expectedVersion * 30}`,
    )
  }
  await assertEngineConsistency(engine)
}
