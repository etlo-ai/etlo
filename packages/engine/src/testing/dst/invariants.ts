import type { Principal } from '../../auth/principal.ts'
import type { DuckDB } from '../../db/duckdb.ts'
import type { MetaDatabase } from '../../db/meta/index.ts'
import type { Engine } from '../../engine.ts'
import type { DeleteHandling } from '../../shared/types.ts'
import { assertEngineConsistency } from '../consistency.ts'
import type { DailyOrderRow, WorldOracle } from './oracle.ts'
import {
  InvariantViolation,
  checkAtomicLedgersConservation,
  checkCustomItemsConservation,
  checkEventsConservation,
  checkHistoryConservation,
  checkOrdersConservation,
  normalizeDate,
} from './oracle-invariants.ts'

export interface CursorTracker {
  cursors: Map<string, number>
  atomicMaxId: number
  allowRegressionFor: Set<string>
}

export interface WapBaseline {
  daily: DailyOrderRow[]
  summary: { total_days: number; grand_total: number; total_orders: number }
}

const duckdbOf = (engine: Engine) => engine['db'] as DuckDB
const metaOf = (engine: Engine) => engine['meta'] as MetaDatabase

function extractCursorMs(state: unknown): number | null {
  if (!state || typeof state !== 'object') return null
  const obj = state as Record<string, unknown>
  if (typeof obj.cursor === 'string') {
    const ms = Date.parse(obj.cursor)
    return Number.isFinite(ms) ? ms : null
  }
  if (obj.partitions && typeof obj.partitions === 'object') {
    const part = (obj.partitions as Record<string, unknown>)['{}'] as Record<string, unknown> | undefined
    if (part && typeof part.cursor === 'string') {
      const ms = Date.parse(part.cursor)
      return Number.isFinite(ms) ? ms : null
    }
  }
  return null
}

export async function checkCheckpointMonotonicity(engine: Engine, tracker: CursorTracker, context: string) {
  const db = duckdbOf(engine)
  const rows = await db.rows<{ source_id: string; stream: string; state: string }>(
    'select source_id, stream, state from _sync.stream_state order by source_id, stream',
  )
  const seen = new Set<string>()
  for (const row of rows) {
    if (row.stream === 'items_overwrite') continue
    const key = `${row.source_id}.${row.stream}`
    seen.add(key)
    verifySavedCursor(key, JSON.parse(row.state) as unknown, tracker, context)
  }

  for (const [key, prev] of tracker.cursors) {
    if (!seen.has(key) && !tracker.allowRegressionFor.has(key)) {
      throw new InvariantViolation(
        'CHECKPOINT_MONOTONICITY',
        `${context}: saved cursor for ${key} disappeared (was ${new Date(prev).toISOString()})`,
        { key, prev: new Date(prev).toISOString() },
      )
    }
  }

  await checkAtomicCursorMonotonicity(db, tracker, context)
  tracker.allowRegressionFor.clear()
}

function verifySavedCursor(key: string, parsed: unknown, tracker: CursorTracker, context: string) {
  const curMs = extractCursorMs(parsed)
  if (curMs === null) return
  const prev = tracker.cursors.get(key)
  if (prev !== undefined && curMs < prev && !tracker.allowRegressionFor.has(key)) {
    throw new InvariantViolation(
      'CHECKPOINT_MONOTONICITY',
      `${context}: saved cursor for ${key} regressed from ${new Date(prev).toISOString()} to ${new Date(curMs).toISOString()}`,
      { key, prev: new Date(prev).toISOString(), current: new Date(curMs).toISOString(), raw: parsed },
    )
  }
  tracker.cursors.set(key, curMs)
}

async function checkAtomicCursorMonotonicity(db: DuckDB, tracker: CursorTracker, context: string) {
  const [srcRow] = await db.rows<{ state: string }>(
    `select state from _sync.source_state where source_id = 'atomic_src'`,
  )
  if (!srcRow) return
  const parsed = JSON.parse(srcRow.state) as { maxId?: number }
  const maxId = parsed.maxId ?? 0
  if (maxId < tracker.atomicMaxId && !tracker.allowRegressionFor.has('atomic_src')) {
    throw new InvariantViolation(
      'CHECKPOINT_MONOTONICITY',
      `${context}: atomic_src source_state maxId regressed from ${tracker.atomicMaxId} to ${maxId}`,
      { prev: tracker.atomicMaxId, current: maxId },
    )
  }
  tracker.atomicMaxId = maxId
}

export async function checkAtomicSourceConsistency(engine: Engine, context: string) {
  const db = duckdbOf(engine)
  const tables = await db.rows<{ table_name: string }>(
    `select table_name from duckdb_tables() where schema_name = 'atomic_src'`,
  )
  const names = new Set(tables.map((t) => t.table_name))
  if (names.size === 0) return
  if (names.has('ledger_a') !== names.has('ledger_b')) {
    throw new InvariantViolation(
      'ATOMIC_SOURCE_CONSISTENCY',
      `${context}: only one of ledger_a / ledger_b exists: ${[...names].join(', ')}`,
    )
  }
  const [a] = await db.rows<{ n: number; max_id: number | null }>(
    'select count(*)::int as n, max(id)::int as max_id from atomic_src.ledger_a',
  )
  const [b] = await db.rows<{ n: number; max_id: number | null }>(
    'select count(*)::int as n, max(id)::int as max_id from atomic_src.ledger_b',
  )
  if (!a || !b || a.n !== b.n || a.max_id !== b.max_id) {
    throw new InvariantViolation(
      'ATOMIC_SOURCE_CONSISTENCY',
      `${context}: atomic_src.ledger_a (${JSON.stringify(a)}) diverged from ledger_b (${JSON.stringify(b)})`,
      { a, b },
    )
  }
}

export async function checkZeroCorruptionAndLeaks(
  engine: Engine,
  context: string,
  opts: { expectCleanStage: boolean; checkFingerprints: boolean },
) {
  if (opts.expectCleanStage && opts.checkFingerprints) {
    try {
      await assertEngineConsistency(engine)
    } catch (error) {
      throw new InvariantViolation('ENGINE_CONSISTENCY', `${context}: ${String(error)}`)
    }
    return
  }

  const db = duckdbOf(engine)
  const meta = metaOf(engine)
  const stageTables = await db.rows<{ name: string }>(
    `select table_name as name from duckdb_tables() where schema_name = '_sync_stage'`,
  )
  const nonSeenStage = stageTables
    .map((r) => r.name)
    .filter((name) => !name.endsWith('__seen') && !name.includes('seen'))
  if (nonSeenStage.length > 0) {
    throw new InvariantViolation(
      'ZERO_LEAKS',
      `${context}: orphaned non-seen _sync_stage tables left behind: ${nonSeenStage.join(', ')}`,
      { nonSeenStage },
    )
  }

  const stagedModels = await db.rows<{ name: string }>(
    `select table_name as name from duckdb_tables() where schema_name = 'models' and starts_with(table_name, '__stage_')
     union all
     select view_name as name from duckdb_views() where schema_name = 'models' and starts_with(view_name, '__stage_')`,
  )
  if (stagedModels.length > 0) {
    throw new InvariantViolation(
      'ZERO_LEAKS',
      `${context}: orphaned staged model objects left behind: ${stagedModels.map((r) => r.name).join(', ')}`,
      { stagedModels },
    )
  }

  const stuck = meta.syncRuns.runningRuns()
  if (stuck.length > 0) {
    throw new InvariantViolation(
      'META_CONSISTENCY',
      `${context}: found stuck running sync_runs while idle: ${stuck.map((r) => `${r.sourceId}:${r.id}`).join(', ')}`,
      { stuck },
    )
  }
}

export async function checkOracleConservation(
  engine: Engine,
  oracle: WorldOracle,
  ordersDeleteMode: DeleteHandling,
  context: string,
) {
  const db = duckdbOf(engine)
  await checkOrdersConservation(db, oracle, ordersDeleteMode, context)
  await checkEventsConservation(db, oracle, context)
  await checkCustomItemsConservation(db, oracle, context)
  await checkHistoryConservation(db, oracle, context)
  await checkAtomicLedgersConservation(db, oracle, context)
}

export async function readModelSnapshots(engine: Engine): Promise<WapBaseline> {
  const db = duckdbOf(engine)
  const dailyRaw = await db.rows<{
    order_date: unknown
    order_count: number
    total_amount: number
    bad_status_count: number
  }>(
    `select order_date, order_count::int as order_count, total_amount::int as total_amount, bad_status_count::int as bad_status_count
     from models.daily_orders order by order_date`,
  )
  const daily: DailyOrderRow[] = dailyRaw.map((r) => ({
    order_date: normalizeDate(r.order_date),
    order_count: Number(r.order_count),
    total_amount: Number(r.total_amount),
    bad_status_count: Number(r.bad_status_count),
  }))
  const [sumRow] = await db.rows<{ total_days: number; grand_total: number; total_orders: number }>(
    `select total_days::int as total_days, grand_total::int as grand_total, total_orders::int as total_orders
     from models.orders_summary`,
  )
  const summary = sumRow
    ? {
        total_days: Number(sumRow.total_days),
        grand_total: Number(sumRow.grand_total),
        total_orders: Number(sumRow.total_orders),
      }
    : { total_days: 0, grand_total: 0, total_orders: 0 }
  return { daily, summary }
}

function assertNoCorruptRowsExposed(live: WapBaseline, context: string) {
  for (const row of live.daily) {
    if (row.total_amount < 0 || row.bad_status_count > 0) {
      throw new InvariantViolation(
        'WAP_GUARANTEE',
        `${context}: broken row exposed in live models.daily_orders`,
        {
          offending: row,
        },
      )
    }
  }
  if (live.summary.grand_total < 0) {
    throw new InvariantViolation(
      'WAP_GUARANTEE',
      `${context}: broken row exposed in live models.orders_summary`,
      {
        summary: live.summary,
      },
    )
  }
}

interface ModelHealthSnapshot {
  checkStatus: string
  heldLive: boolean
  error: string | null
}

function isModelHealthy(status: ModelHealthSnapshot | undefined): boolean {
  return status !== undefined && status.checkStatus === 'passing' && !status.heldLive && status.error === null
}

async function assertPoisonedHeldLive(
  db: DuckDB,
  live: WapBaseline,
  lastGood: WapBaseline,
  dailyStatus: ModelHealthSnapshot | undefined,
  expectConverged: boolean,
  context: string,
) {
  const [landedPoison] = await db.rows<{ n: number }>(
    `select count(*)::int as n from http_src.orders where amount < 0 or status = 'CORRUPT' or note is null`,
  )
  const poisonLanded = (landedPoison?.n ?? 0) > 0
  const isBlocked = dailyStatus?.checkStatus === 'blocked' && dailyStatus.heldLive
  if (expectConverged && !isBlocked) {
    throw new InvariantViolation(
      'WAP_GUARANTEE',
      `${context}: expected daily_orders blocked & heldLive=true while poisoned`,
      { dailyStatus, live },
    )
  }
  if ((expectConverged || poisonLanded) && JSON.stringify(live) !== JSON.stringify(lastGood)) {
    throw new InvariantViolation(
      'WAP_GUARANTEE',
      `${context}: live models mutated while poison landed in warehouse`,
      { live, expectedHeld: lastGood, dailyStatus },
    )
  }
}

export async function checkWapGuarantee(
  engine: Engine,
  principal: Principal,
  oracle: WorldOracle,
  lastGood: WapBaseline,
  context: string,
  opts: { expectConverged: boolean },
) {
  const db = duckdbOf(engine)
  const statuses = await engine.modelStatuses(principal)
  const dailyStatus = statuses.find((s) => s.name === 'daily_orders')
  const summaryStatus = statuses.find((s) => s.name === 'orders_summary')
  const live = await readModelSnapshots(engine)

  assertNoCorruptRowsExposed(live, context)
  if (oracle.poisoned) {
    await assertPoisonedHeldLive(db, live, lastGood, dailyStatus, opts.expectConverged, context)
    return
  }
  if (!opts.expectConverged) return
  await checkHealedConvergence(db, oracle, live, dailyStatus, summaryStatus, context)
}

async function checkHealedConvergence(
  db: DuckDB,
  oracle: WorldOracle,
  live: WapBaseline,
  dailyStatus: ModelHealthSnapshot | undefined,
  summaryStatus: ModelHealthSnapshot | undefined,
  context: string,
) {
  if (!isModelHealthy(dailyStatus) || !isModelHealthy(summaryStatus)) {
    throw new InvariantViolation(
      'WAP_CONVERGENCE',
      `${context}: models did not converge to passing after heal`,
      {
        dailyStatus,
        summaryStatus,
      },
    )
  }
  const expected: WapBaseline = {
    daily: oracle.expectedDailyOrders(),
    summary: oracle.expectedOrdersSummary(),
  }
  if (JSON.stringify(live) !== JSON.stringify(expected)) {
    throw new InvariantViolation('WAP_CONVERGENCE', `${context}: live models do not match healed oracle`, {
      live,
      expected,
    })
  }
  await checkAuxModelsConvergence(db, oracle, context)
}

async function checkAuxModelsConvergence(db: DuckDB, oracle: WorldOracle, context: string) {
  const [evProj] = await db.rows<{ n: number }>('select count(*)::int as n from models.events_projection')
  if (evProj?.n !== oracle.driftEvents.size) {
    throw new InvariantViolation(
      'MODEL_CONVERGENCE',
      `${context}: models.events_projection has ${evProj?.n} rows, expected ${oracle.driftEvents.size}`,
    )
  }
  const [histRollup] = await db.rows<{ n: number; total_val: number }>(
    'select live_count::int as n, total_val::int as total_val from models.history_rollup',
  )
  const liveCustom = [...oracle.customItems.values()].filter((i) => !i.deleted)
  const expVal = liveCustom.reduce((sum, item) => sum + item.val, 0)
  if (histRollup?.n !== liveCustom.length || histRollup?.total_val !== expVal) {
    throw new InvariantViolation(
      'MODEL_CONVERGENCE',
      `${context}: models.history_rollup mismatch (got ${JSON.stringify(histRollup)}, expected n=${liveCustom.length}, val=${expVal})`,
    )
  }
}

export interface FullWarehouseSnapshot {
  tables: Record<string, { rowCount: number; rows: unknown[] }>
  models: WapBaseline & { eventsCount: number; historyRollup: unknown }
}

export async function captureWarehouseSnapshot(engine: Engine): Promise<FullWarehouseSnapshot> {
  const db = duckdbOf(engine)
  const tableSpecs = [
    ['http_src.orders', 'select * exclude (_synced_at) from http_src.orders order by id'],
    ['http_src.events', 'select id::int as id, updated_at from http_src.events order by id'],
    [
      'custom_src.items_merge_remove',
      'select * exclude (_synced_at) from custom_src.items_merge_remove order by id',
    ],
    [
      'custom_src.items_merge_mark',
      'select * exclude (_synced_at) from custom_src.items_merge_mark order by id',
    ],
    [
      'custom_src.items_overwrite',
      'select * exclude (_synced_at) from custom_src.items_overwrite order by id',
    ],
    [
      'custom_src.items_append',
      'select * exclude (_synced_at) from custom_src.items_append order by id, updated_at, val, tag',
    ],
    [
      'custom_src.items_history__current',
      'select * exclude (_synced_at, _valid_from) from custom_src.items_history__current order by id',
    ],
    ['atomic_src.ledger_a', 'select * exclude (_synced_at) from atomic_src.ledger_a order by id'],
    ['atomic_src.ledger_b', 'select * exclude (_synced_at) from atomic_src.ledger_b order by id'],
  ] as const

  const tables: Record<string, { rowCount: number; rows: unknown[] }> = {}
  for (const [name, sql] of tableSpecs) {
    const rows = await db.rows(sql)
    tables[name] = { rowCount: rows.length, rows }
  }
  const models = await readModelSnapshots(engine)
  const [ev] = await db.rows<{ n: number }>('select count(*)::int as n from models.events_projection')
  const [hr] = await db.rows('select * from models.history_rollup')
  return { tables, models: { ...models, eventsCount: ev?.n ?? -1, historyRollup: hr } }
}

export function assertSnapshotsIdentical(
  before: FullWarehouseSnapshot,
  after: FullWarehouseSnapshot,
  context: string,
) {
  for (const name of Object.keys(before.tables)) {
    const b = before.tables[name]
    const a = after.tables[name]
    if (!b || !a || b.rowCount !== a.rowCount || JSON.stringify(b.rows) !== JSON.stringify(a.rows)) {
      throw new InvariantViolation('IDEMPOTENCY', `${context}: clean no-op sync mutated table ${name}`, {
        table: name,
        before: b,
        after: a,
      })
    }
  }
  if (JSON.stringify(before.models) !== JSON.stringify(after.models)) {
    throw new InvariantViolation('IDEMPOTENCY', `${context}: clean no-op sync mutated model outputs`, {
      before: before.models,
      after: after.models,
    })
  }
}
