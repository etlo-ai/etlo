import { describe, expect, test } from 'bun:test'
import type { DatabaseTable } from '~/lib/engine'
import { TUNNEL_FIELDS } from '@etlo/connector-sdk/tunnel-settings'
import type { ConfigField } from '~/features/connectors/setup-progress'
import {
  connectionTyped,
  cursorChoice,
  cursorPicked,
  perTableChanged,
  pickedCursors,
  pickedSnapshotDays,
  savedCursors,
  savedSnapshotDays,
  pickedLabel,
  snapshotDayChoices,
  tableReadLabel,
  snapshotDaysAfterCursor,
  snapshotDaysOf,
  snapshotDaysPicked,
  tableSettingsShown,
  rowsLabel,
  savedTables,
  shownTables,
  sizeLabel,
  tablesChanged,
  toggledTable,
} from './table-picker'

const table = (schema: string, name: string, about: Partial<DatabaseTable> = {}): DatabaseTable => ({
  schema,
  name,
  kind: 'table',
  estimatedRows: 10,
  sizeBytes: 8192,
  readable: true,
  hasPrimaryKey: true,
  replicaIdentity: 'carries the primary key',
  cursorCandidates: [],
  ...about,
})

const orders = table('public', 'orders')
const customers = table('public', 'customers')
const lines = table('sales', 'order_lines')
const salaries = table('payroll', 'salaries', { readable: false })
const listed = [orders, customers, lines, salaries]

describe('the table picker', () => {
  test('groups the tables by schema, public first, and searches schema and name', () => {
    expect(shownTables(listed, [], '')).toEqual([
      { schema: 'public', tables: [orders, customers], missing: [] },
      { schema: 'payroll', tables: [salaries], missing: [] },
      { schema: 'sales', tables: [lines], missing: [] },
    ])
    expect(shownTables(listed, [], 'ORDER')).toEqual([
      { schema: 'public', tables: [orders], missing: [] },
      { schema: 'sales', tables: [lines], missing: [] },
    ])
    expect(shownTables(listed, [], 'sales.')).toEqual([{ schema: 'sales', tables: [lines], missing: [] }])
  })

  test('keeps a picked table the database no longer lists, so it can be unticked', () => {
    expect(shownTables(listed, ['public.gone', 'public.orders'], 'gone')).toEqual([
      { schema: 'public', tables: [], missing: ['public.gone'] },
    ])
  })

  test('ticks a table by schema.table, and never one the role may not read', () => {
    expect(toggledTable([], orders, true)).toEqual(['public.orders'])
    expect(toggledTable(['public.orders', 'sales.order_lines'], orders, false)).toEqual(['sales.order_lines'])
    expect(toggledTable([], salaries, true)).toEqual([])
    expect(toggledTable(['payroll.salaries'], salaries, false)).toEqual([])
  })

  test('ticks a table whose schema or name holds a dot apart from the other that reads the same', () => {
    const inSchema = table('finance.ops', 'ledger')
    const inName = table('finance', 'ops.ledger')
    const picked = toggledTable(toggledTable([], inSchema, true), inName, true)
    expect(picked).toEqual(['"finance.ops".ledger', 'finance."ops.ledger"'])
    expect(shownTables([], picked, '').map(({ schema, missing }) => [schema, missing])).toEqual([
      ['finance', ['finance."ops.ledger"']],
      ['finance.ops', ['"finance.ops".ledger']],
    ])
  })

  test('says what a tick costs: rows and size, or that the database has no estimate', () => {
    expect(rowsLabel(0)).toBe('no rows')
    expect(rowsLabel(1)).toBe('≈1 row')
    expect(rowsLabel(1_234_567)).toBe('≈1.2M rows')
    expect(rowsLabel(950)).toBe('≈950 rows')
    expect(rowsLabel('unknown')).toBe('rows unknown')
    expect(sizeLabel(8192)).toBe('8 KB')
    expect(sizeLabel(5_368_709_120)).toBe('5 GB')
    expect(sizeLabel(0)).toBe('empty')
    expect(sizeLabel('unknown')).toBeNull()
  })

  test('counts the tables picked', () => {
    expect(pickedLabel([], listed)).toBe('Tick the tables to sync.')
    expect(pickedLabel(['public.orders'], listed)).toBe('1 of 4 tables syncs.')
    expect(pickedLabel(['public.orders', 'sales.order_lines'], listed)).toBe('2 of 4 tables sync.')
  })

  test('lists the tables once every required setting but the tables holds a value', () => {
    const fields: ConfigField[] = [
      { key: 'host', label: 'Host', type: 'string', required: true },
      { key: 'port', label: 'Port', type: 'number', required: true },
      { key: 'password', label: 'Password', type: 'secret', required: true },
      { key: 'note', label: 'Note', type: 'string' },
      { key: 'tables', label: 'Tables', type: 'tables', required: true },
    ]
    expect(connectionTyped(fields, { host: 'db', port: '5432', password: '' })).toBe(false)
    expect(connectionTyped(fields, { host: ' ', port: '5432', password: 'pw' })).toBe(false)
    expect(connectionTyped(fields, { host: 'db', port: '5432', password: 'pw' })).toBe(true)
  })

  test('the connection counts as typed without the required fields of a choice not picked', () => {
    const fields: ConfigField[] = [
      { key: 'host', label: 'Host', type: 'string', required: true },
      ...TUNNEL_FIELDS,
    ]
    expect(connectionTyped(fields, { host: 'db', connect: 'direct' })).toBe(true)
    const tunnelled = {
      host: 'db',
      connect: 'ssh-tunnel',
      sshHost: 'bastion',
      sshUser: 'etlo',
      sshSignIn: 'agent',
    }
    expect(connectionTyped(fields, tunnelled)).toBe(true)
    expect(connectionTyped(fields, { ...tunnelled, sshSignIn: 'password' })).toBe(false)
  })

  test("a saved source's tables are what its file names, changed only when the set differs", () => {
    expect(savedTables(['public.orders', 'sales.lines'])).toEqual(['public.orders', 'sales.lines'])
    expect(savedTables(undefined)).toEqual([])
    expect(tablesChanged(['public.orders', 'sales.lines'], ['sales.lines', 'public.orders'])).toBe(false)
    expect(tablesChanged(['public.orders'], ['public.orders', 'sales.lines'])).toBe(true)
    expect(tablesChanged(['public.orders', 'sales.lines'], ['public.orders'])).toBe(true)
  })
})

describe("a ticked table's cursor column", () => {
  const timed = table('public', 'events', { cursorCandidates: ['id', 'updated_at'] })

  test('offers the timestamp and integer columns, and picks none', () => {
    expect(cursorChoice(timed, 'by query')).toEqual({ kind: 'candidates', columns: ['id', 'updated_at'] })
    expect(pickedCursors({}, ['public.events'])).toEqual({})
  })

  test('is not offered for a table without a primary key or without a candidate, saying why', () => {
    const keyless = table('public', 'visits', { hasPrimaryKey: false, cursorCandidates: ['seen_at'] })
    expect(cursorChoice(keyless, 'by query')).toEqual({
      kind: 'read whole',
      reason: 'No primary key for a cursor to merge on',
    })
    expect(cursorChoice(orders, 'by query')).toEqual({
      kind: 'read whole',
      reason: 'No timestamp or integer column for a cursor',
    })
  })

  test('is not offered in a source read by logical replication, where a table without a primary key is read whole, saying why', () => {
    const keyless = table('public', 'visits', { hasPrimaryKey: false, cursorCandidates: ['seen_at'] })
    expect(cursorChoice(timed, 'by replication')).toEqual({ kind: 'followed' })
    expect(cursorChoice(keyless, 'by replication')).toEqual({
      kind: 'read whole',
      reason: 'No primary key, which logical replication needs to match rows',
    })
  })

  test("is not offered in a source read by logical replication for a table whose replica identity isn't its primary key, which is read whole, saying why", () => {
    const ledgers = table('public', 'ledgers', { replicaIdentity: 'lacks the primary key' })
    expect(cursorChoice(ledgers, 'by replication')).toEqual({
      kind: 'read whole',
      reason: "Its replica identity isn't its primary key. Run alter table … replica identity default",
    })
  })

  test("names the statement for each partition of a partitioned table whose replica identity isn't its primary key, since the parent's doesn't reach them", () => {
    const readings = table('public', 'readings', {
      kind: 'partitioned table',
      replicaIdentity: 'lacks the primary key',
    })
    expect(cursorChoice(readings, 'by replication')).toEqual({
      kind: 'read whole',
      reason:
        "Its replica identity, or a partition's, isn't its primary key. Run alter table … replica identity default on it and on each partition",
    })
  })

  test('names how the ticked table is read: by snapshot until a cursor column is picked, then incrementally past it', () => {
    const offered = cursorChoice(timed, 'by query')
    expect(tableReadLabel(offered, null)).toBe('Snapshot')
    expect(tableReadLabel(offered, 'updated_at')).toBe('Incremental · updated_at')
    expect(tableReadLabel(cursorChoice(orders, 'by query'), null)).toBe('Snapshot')
    expect(tableReadLabel(cursorChoice(timed, 'by replication'), null)).toBe('Logical replication')
  })

  test('is set, changed and cleared per table, and goes with a table unticked', () => {
    const set = cursorPicked({}, 'public.events', 'updated_at')
    expect(set).toEqual({ 'public.events': 'updated_at' })
    const both = cursorPicked(set, 'public.orders', 'id')
    expect(cursorPicked(both, 'public.events', 'id')).toEqual({
      'public.events': 'id',
      'public.orders': 'id',
    })
    expect(cursorPicked(both, 'public.events', null)).toEqual({ 'public.orders': 'id' })
    expect(pickedCursors(both, ['public.orders'])).toEqual({ 'public.orders': 'id' })
  })

  test("the source's settings know a cursor changed or cleared from the saved ones", () => {
    const saved = savedCursors({ 'public.events': 'updated_at' })
    expect(savedCursors(undefined)).toEqual({})
    expect(perTableChanged(saved, { 'public.events': 'updated_at' })).toBe(false)
    expect(perTableChanged(saved, { 'public.events': 'id' })).toBe(true)
    expect(perTableChanged(saved, {})).toBe(true)
  })
})

describe('a table read by a cursor, read in full every so many days', () => {
  test('is every 7 days until changed, and turned off or set back to 7 holds only what differs', () => {
    expect(snapshotDaysOf({}, 'public.events')).toBe(7)
    const monthly = snapshotDaysPicked({}, 'public.events', 30)
    expect(monthly).toEqual({ 'public.events': 30 })
    expect(snapshotDaysPicked(monthly, 'public.orders', 'off')).toEqual({
      'public.events': 30,
      'public.orders': 'off',
    })
    expect(snapshotDaysPicked(monthly, 'public.events', 7)).toEqual({})
  })

  test('offers a day, a week, a month, a quarter or never, and keeps a saved number of days it does not offer', () => {
    expect(snapshotDayChoices(7).map(({ label }) => label)).toEqual([
      'Every day',
      'Every 7 days',
      'Every 30 days',
      'Every 90 days',
      'Never',
    ])
    expect(snapshotDayChoices(14).map(({ value }) => value)).toEqual([1, 7, 14, 30, 90, 'off'])
  })

  test('goes with its table unticked or its cursor cleared, and the saved setting keeps only days or off', () => {
    const both = { 'public.events': 30, 'public.orders': 'off' } as const
    expect(pickedSnapshotDays(both, ['public.orders'])).toEqual({ 'public.orders': 'off' })
    expect(snapshotDaysAfterCursor(both, 'public.events', null)).toEqual({ 'public.orders': 'off' })
    expect(snapshotDaysAfterCursor(both, 'public.events', 'changed_at')).toEqual(both)
    expect(savedSnapshotDays({ 'public.events': 30, 'public.orders': 'never' })).toEqual({
      'public.events': 30,
    })
    expect(savedSnapshotDays(undefined)).toEqual({})
  })
})

test("a ticked table's cursor shows while it can be read, and how often it is read in full once it is read by query past a cursor", () => {
  const cursors = { 'public.orders': 'updated_at' }
  expect(tableSettingsShown(orders, true, 'by query', cursors)).toEqual({ cursor: true, snapshotDays: true })
  expect(tableSettingsShown(customers, true, 'by query', cursors)).toEqual({
    cursor: true,
    snapshotDays: false,
  })
  expect(tableSettingsShown(orders, true, 'by replication', cursors)).toEqual({
    cursor: true,
    snapshotDays: false,
  })
  expect(tableSettingsShown(orders, false, 'by query', cursors)).toEqual({
    cursor: false,
    snapshotDays: false,
  })
  expect(tableSettingsShown(salaries, true, 'by query', { 'payroll.salaries': 'paid_at' })).toEqual({
    cursor: false,
    snapshotDays: false,
  })
})

test('how often a table followed by logical replication is read in full shows for a partitioned one alone, the one whose truncated partitions send no change', () => {
  const readings = table('public', 'readings', { kind: 'partitioned table' })
  const unfollowed = table('public', 'gauges', {
    kind: 'partitioned table',
    replicaIdentity: 'lacks the primary key',
  })
  expect(tableSettingsShown(readings, true, 'by replication', {})).toEqual({
    cursor: true,
    snapshotDays: true,
  })
  expect(tableSettingsShown(readings, false, 'by replication', {})).toEqual({
    cursor: false,
    snapshotDays: false,
  })
  expect(tableSettingsShown(orders, true, 'by replication', {})).toEqual({
    cursor: true,
    snapshotDays: false,
  })
  expect(tableSettingsShown(unfollowed, true, 'by replication', {})).toEqual({
    cursor: true,
    snapshotDays: false,
  })
  expect(tableSettingsShown(readings, true, 'by query', {})).toEqual({ cursor: true, snapshotDays: false })
})
