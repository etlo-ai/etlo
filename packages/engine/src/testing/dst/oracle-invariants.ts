import type { DuckDB } from '../../db/duckdb.ts'
import type { DeleteHandling } from '../../shared/types.ts'
import type { CustomItem, OrderRecord, WorldOracle } from './oracle.ts'

export class InvariantViolation extends Error {
  constructor(
    readonly invariant: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(`[${invariant}] ${message}`)
    this.name = 'InvariantViolation'
  }
}

export function normalizeDate(val: unknown): string {
  if (val instanceof Date) return val.toISOString().slice(0, 10)
  const text = String(val)
  return text.length >= 10 ? text.slice(0, 10) : text
}

interface ActualOrderRow {
  id: number
  order_date: unknown
  amount: number
  status: string
  note: string | null
  _deleted?: boolean
}

function assertDeletedOrder(
  expected: OrderRecord,
  actual: ActualOrderRow | undefined,
  deleteMode: DeleteHandling,
  context: string,
) {
  if (deleteMode === 'remove' && actual !== undefined) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: deleted order id=${expected.id} still present in http_src.orders`,
      { expected, actual },
    )
  }
  if (deleteMode === 'mark' && actual?._deleted !== true) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: deleted order id=${expected.id} not marked _deleted=true`,
      { expected, actual },
    )
  }
}

function assertLiveOrder(
  expected: OrderRecord,
  actual: ActualOrderRow | undefined,
  deleteMode: DeleteHandling,
  context: string,
) {
  if (!actual || (deleteMode === 'mark' && actual._deleted === true)) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: live order id=${expected.id} missing or falsely deleted`,
      { expected, actual },
    )
  }
  const same =
    normalizeDate(actual.order_date) === expected.order_date &&
    actual.amount === expected.amount &&
    actual.status === expected.status &&
    actual.note === expected.note
  if (!same) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: order id=${expected.id} value mismatch in http_src.orders`,
      { expected, actual },
    )
  }
}

export async function checkOrdersConservation(
  db: DuckDB,
  oracle: WorldOracle,
  deleteMode: DeleteHandling,
  context: string,
) {
  const sql =
    deleteMode === 'mark'
      ? 'select id::int as id, order_date, amount::int as amount, status, note, _deleted from http_src.orders order by id'
      : 'select id::int as id, order_date, amount::int as amount, status, note from http_src.orders order by id'
  const rows = await db.rows<ActualOrderRow>(sql)
  const ids = rows.map((r) => r.id)
  if (new Set(ids).size !== ids.length) {
    throw new InvariantViolation('ORACLE_CONSERVATION', `${context}: duplicate PKs in http_src.orders`, {
      ids,
    })
  }
  const byId = new Map(rows.map((r) => [r.id, r]))
  for (const expected of oracle.orders.values()) {
    if (expected.deleted) assertDeletedOrder(expected, byId.get(expected.id), deleteMode, context)
    else assertLiveOrder(expected, byId.get(expected.id), deleteMode, context)
  }
  if (deleteMode === 'remove') {
    const liveCount = [...oracle.orders.values()].filter((o) => !o.deleted).length
    if (rows.length !== liveCount) {
      throw new InvariantViolation(
        'ORACLE_CONSERVATION',
        `${context}: http_src.orders row count ${rows.length} != expected live ${liveCount}`,
      )
    }
  }
}

export async function checkEventsConservation(db: DuckDB, oracle: WorldOracle, context: string) {
  const rows = await db.rows<{ id: number }>('select id::int as id from http_src.events order by id')
  const ids = rows.map((r) => r.id)
  const expectedIds = [...oracle.driftEvents.keys()].sort((a, b) => a - b)
  if (JSON.stringify(ids) !== JSON.stringify(expectedIds)) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: http_src.events ids mismatch (got ${ids.length}, expected ${expectedIds.length})`,
      { got: ids, expected: expectedIds },
    )
  }
  const cols = await db.rows<{ column_name: string; data_type: string }>(
    `select column_name, data_type from duckdb_columns() where schema_name = 'http_src' and table_name = 'events'`,
  )
  const colTypes = new Map(cols.map((c) => [c.column_name, c.data_type]))
  if (colTypes.get('_synced_at') !== 'TIMESTAMP' || colTypes.get('_sync_errors') !== 'JSON') {
    throw new InvariantViolation(
      'SCHEMA_DRIFT_SAFETY',
      `${context}: http_src.events bookkeeping columns corrupted`,
      {
        cols,
      },
    )
  }
  if (colTypes.has('_deleted') && colTypes.get('_deleted') !== 'BOOLEAN') {
    throw new InvariantViolation(
      'SCHEMA_DRIFT_SAFETY',
      `${context}: http_src.events._deleted corrupted to ${colTypes.get('_deleted')}`,
      { cols },
    )
  }
}

export async function checkCustomItemsConservation(db: DuckDB, oracle: WorldOracle, context: string) {
  const expectedLive = [...oracle.customItems.values()].filter((i) => !i.deleted).sort((a, b) => a.id - b.id)

  const mergeRemove = await db.rows<{ id: number; item_date: unknown; val: number; tag: string }>(
    'select id::int as id, item_date, val::int as val, tag from custom_src.items_merge_remove order by id',
  )
  assertCustomRowsMatch('custom_src.items_merge_remove', mergeRemove, expectedLive, context)

  const overwrite = await db.rows<{ id: number; item_date: unknown; val: number; tag: string }>(
    'select id::int as id, item_date, val::int as val, tag from custom_src.items_overwrite order by id',
  )
  assertCustomRowsMatch('custom_src.items_overwrite', overwrite, expectedLive, context)

  const [owState] = await db.rows<{ state: string }>(
    `select state from _sync.stream_state where source_id = 'custom_src' and stream = 'items_overwrite'`,
  )
  if (owState) {
    throw new InvariantViolation(
      'ZERO_LEAKS',
      `${context}: leftover _sync.stream_state for overwrite stream: ${owState.state}`,
    )
  }

  await checkMarkAndAppendItems(db, oracle, context)
}

async function checkMarkAndAppendItems(db: DuckDB, oracle: WorldOracle, context: string) {
  const markRows = await db.rows<{
    id: number
    item_date: unknown
    val: number
    tag: string
    _deleted: boolean
  }>(
    'select id::int as id, item_date, val::int as val, tag, _deleted from custom_src.items_merge_mark order by id',
  )
  assertMarkedCustomRows('custom_src.items_merge_mark', markRows, oracle.customItems, context)

  const dups = await db.rows<{ id: number; n: number }>(
    `select id::int as id, count(*)::int as n from custom_src.items_append
     group by id, updated_at, item_date, val, tag having count(*) > 1`,
  )
  if (dups.length > 0) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: exact duplicate rows in custom_src.items_append`,
      {
        dups,
      },
    )
  }
  const latest = await db.rows<{ id: number; val: number; tag: string }>(
    `select id::int as id, val::int as val, tag from custom_src.items_append
     qualify row_number() over (partition by id order by updated_at desc, _synced_at desc) = 1`,
  )
  const byId = new Map(latest.map((r) => [r.id, r]))
  for (const exp of oracle.customItems.values()) {
    if (exp.deleted) continue
    const act = byId.get(exp.id)
    if (!act || act.val !== exp.val || act.tag !== exp.tag) {
      throw new InvariantViolation(
        'ORACLE_CONSERVATION',
        `${context}: custom_src.items_append missing/stale latest version for id=${exp.id}`,
        { exp, act },
      )
    }
  }
}

export async function checkHistoryConservation(db: DuckDB, oracle: WorldOracle, context: string) {
  const multiActive = await db.rows<{ id: number; n: number }>(
    'select id::int as id, count(*)::int as n from custom_src.items_history where _active group by id having count(*) > 1',
  )
  if (multiActive.length > 0) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: multiple _active=true rows per PK in custom_src.items_history`,
      { multiActive },
    )
  }
  const activeRows = await db.rows<{
    id: number
    item_date: unknown
    val: number
    tag: string
    _deleted: boolean
  }>(
    'select id::int as id, item_date, val::int as val, tag, _deleted from custom_src.items_history where _active order by id',
  )
  assertMarkedCustomRows('custom_src.items_history', activeRows, oracle.customItems, context)

  const curRows = await db.rows<{ id: number; item_date: unknown; val: number; tag: string }>(
    'select id::int as id, item_date, val::int as val, tag from custom_src.items_history__current order by id',
  )
  const expectedLive = [...oracle.customItems.values()].filter((i) => !i.deleted).sort((a, b) => a.id - b.id)
  assertCustomRowsMatch('custom_src.items_history__current', curRows, expectedLive, context)
}

export async function checkAtomicLedgersConservation(db: DuckDB, oracle: WorldOracle, context: string) {
  for (const [name, map] of [
    ['ledger_a', oracle.ledgerA],
    ['ledger_b', oracle.ledgerB],
  ] as const) {
    const rows = await db.rows<{ id: number; amount: number }>(
      `select id::int as id, amount::int as amount from atomic_src.${name} order by id`,
    )
    const exp = [...map.values()].sort((a, b) => a.id - b.id)
    const mismatched =
      rows.length !== exp.length || rows.some((r, i) => r.id !== exp[i]?.id || r.amount !== exp[i]?.amount)
    if (mismatched) {
      throw new InvariantViolation(
        'ORACLE_CONSERVATION',
        `${context}: atomic_src.${name} mismatch (got ${rows.length}, expected ${exp.length})`,
        { got: rows, expected: exp },
      )
    }
  }
}

function assertMarkedCustomRows(
  table: string,
  rows: { id: number; item_date: unknown; val: number; tag: string; _deleted: boolean }[],
  expectedMap: Map<number, CustomItem>,
  context: string,
) {
  const byId = new Map(rows.map((r) => [r.id, r]))
  if (byId.size !== rows.length) {
    throw new InvariantViolation('ORACLE_CONSERVATION', `${context}: duplicate PKs in ${table}`)
  }
  for (const exp of expectedMap.values()) {
    const act = byId.get(exp.id)
    if (!act || act._deleted !== exp.deleted) {
      throw new InvariantViolation(
        'ORACLE_CONSERVATION',
        `${context}: ${table} id=${exp.id} missing or _deleted mismatch`,
        { exp, act },
      )
    }
    const valMatches =
      exp.deleted ||
      (act.val === exp.val && act.tag === exp.tag && normalizeDate(act.item_date) === exp.item_date)
    if (!valMatches) {
      throw new InvariantViolation(
        'ORACLE_CONSERVATION',
        `${context}: ${table} id=${exp.id} value mismatch`,
        {
          exp,
          act,
        },
      )
    }
  }
}

function assertCustomRowsMatch(
  table: string,
  actual: { id: number; item_date: unknown; val: number; tag: string }[],
  expected: { id: number; item_date: string; val: number; tag: string }[],
  context: string,
) {
  if (actual.length !== expected.length) {
    throw new InvariantViolation(
      'ORACLE_CONSERVATION',
      `${context}: ${table} row count ${actual.length} != expected ${expected.length}`,
      { actual, expected },
    )
  }
  for (const [index, exp] of expected.entries()) {
    const act = actual[index]
    const same =
      act !== undefined &&
      act.id === exp.id &&
      normalizeDate(act.item_date) === exp.item_date &&
      act.val === exp.val &&
      act.tag === exp.tag
    if (!same) {
      throw new InvariantViolation('ORACLE_CONSERVATION', `${context}: ${table} mismatch at id=${exp.id}`, {
        actual: act,
        expected: exp,
      })
    }
  }
}
