import { addDays, parseDay, type Day } from '@etlo/calendar'
import { z } from 'zod'
import type { MetaDatabase } from '../db/meta/index.ts'
import { ident, literal, qualified, stripTrailingSemicolons } from '../db/sql.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { ColumnKind, QueryResult } from '../shared/types.ts'
import { truncateCells } from '../shared/truncate-cells.ts'
import { tableProfiles, type TableProfile } from './column-profiles.ts'

const FILTER_OPS = [
  'is_null',
  'not_null',
  'contains',
  'not_contains',
  'equals',
  'not_equals',
  'starts_with',
  'ends_with',
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'between',
  'on',
  'before',
  'after',
  'date_between',
  'is_true',
  'is_false',
] as const

export type FilterOp = (typeof FILTER_OPS)[number]

const cellValue = z.union([z.string(), z.number()])

const columnFilterSchema = z.object({
  column: z.string(),
  op: z.enum(FILTER_OPS),
  value: cellValue.optional(),
  to: cellValue.optional(),
})

export type ColumnFilter = z.infer<typeof columnFilterSchema>

const sortSpecSchema = z.object({ column: z.string(), desc: z.boolean().optional() })

export type SortSpec = z.infer<typeof sortSpecSchema>

export const browseInputSchema = z.object({
  sort: z.array(sortSpecSchema).optional(),
  filters: z.array(columnFilterSchema).optional(),
  offset: z.number().optional(),
  limit: z.number().optional(),
})

export type BrowseInput = z.infer<typeof browseInputSchema>

export interface BrowseResult extends QueryResult {
  total: number
  offset: number
  limit: number
  sql: string
  baseSql: string
  durationMs: number
}

type Column = { name: string; kind: ColumnKind }

const MAX_PAGE_SIZE = 500
const MAX_CELL_LENGTH = 2_000

const COMPARISONS: Partial<Record<FilterOp, string>> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
}
const TEXT_FUNCTIONS: Partial<Record<FilterOp, string>> = {
  contains: 'contains',
  not_contains: 'contains',
  starts_with: 'starts_with',
  ends_with: 'ends_with',
}

function numberLiteral(value: unknown) {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN
  if (!Number.isFinite(n)) throw new Error(`"${String(value)}" is not a number`)
  return String(n)
}

function textLiteral(value: unknown) {
  if (typeof value !== 'string' && typeof value !== 'number') throw new Error('Expected a text value')
  const text = String(value)
  if (text.includes('\0')) throw new Error('Text values cannot contain NUL characters')
  return literal(text)
}

function parseFilterDay(value: unknown): Day {
  const day = typeof value === 'string' ? parseDay(value) : null
  if (!day) throw new Error(`"${String(value)}" is not a date (YYYY-MM-DD)`)
  return day
}

function dateLiteral(value: unknown) {
  return `DATE ${literal(parseFilterDay(value))}`
}

function timestampStart(day: Day) {
  return `TIMESTAMP ${literal(`${day} 00:00:00`)}`
}

type DateFilterOp = 'on' | 'before' | 'after' | 'date_between'

function dateCondition(op: DateFilterOp, col: string, kind: 'date' | 'timestamp', filter: ColumnFilter) {
  if (kind === 'date') {
    switch (op) {
      case 'on':
        return `${col} = ${dateLiteral(filter.value)}`
      case 'before':
        return `${col} < ${dateLiteral(filter.value)}`
      case 'after':
        return `${col} > ${dateLiteral(filter.value)}`
      case 'date_between':
        return `${col} between ${dateLiteral(filter.value)} and ${dateLiteral(filter.to)}`
    }
  }
  switch (op) {
    case 'on': {
      const start = parseFilterDay(filter.value)
      return `${col} >= ${timestampStart(start)} and ${col} < ${timestampStart(addDays(start, 1))}`
    }
    case 'before':
      return `${col} < ${timestampStart(parseFilterDay(filter.value))}`
    case 'after':
      return `${col} >= ${timestampStart(addDays(parseFilterDay(filter.value), 1))}`
    case 'date_between':
      return `${col} >= ${timestampStart(parseFilterDay(filter.value))} and ${col} < ${timestampStart(addDays(parseFilterDay(filter.to), 1))}`
  }
}

function condition(filter: ColumnFilter, column: Column) {
  const col = ident(column.name)
  const asText = column.kind === 'string' ? col : `cast(${col} as varchar)`
  const requireKind = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`"${column.name}" is not ${what}`)
  }

  switch (filter.op) {
    case 'is_null':
      return `${col} is null`
    case 'not_null':
      return `${col} is not null`
    case 'contains':
    case 'not_contains':
    case 'starts_with':
    case 'ends_with': {
      const test = `${TEXT_FUNCTIONS[filter.op]}(lower(${asText}), lower(${textLiteral(filter.value)}))`
      return filter.op === 'not_contains' ? `not coalesce(${test}, false)` : test
    }
    case 'equals':
      return `${asText} = ${textLiteral(filter.value)}`
    case 'not_equals':
      return `${asText} is distinct from ${textLiteral(filter.value)}`
    case 'eq':
    case 'neq':
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      requireKind(column.kind === 'number', 'a number column')
      return `${col} ${COMPARISONS[filter.op]} ${numberLiteral(filter.value)}`
    case 'between':
      requireKind(column.kind === 'number', 'a number column')
      return `${col} between ${numberLiteral(filter.value)} and ${numberLiteral(filter.to)}`
    case 'on':
    case 'before':
    case 'after':
    case 'date_between':
      if (column.kind !== 'date' && column.kind !== 'timestamp') {
        throw new Error(`"${column.name}" is not a date column`)
      }
      return dateCondition(filter.op, col, column.kind, filter)
    case 'is_true':
    case 'is_false':
      requireKind(column.kind === 'boolean', 'a true/false column')
      return `${col} = ${filter.op === 'is_true'}`
    default:
      throw new Error(`Unknown filter "${String((filter as ColumnFilter).op)}"`)
  }
}

function pageBounds(input: BrowseInput) {
  const limit = input.limit ?? 50
  const offset = input.offset ?? 0
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
    throw new Error(`limit must be between 1 and ${MAX_PAGE_SIZE}`)
  }
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer')
  return { limit, offset }
}

export function compileBrowse(from: string, columns: Column[], input: BrowseInput) {
  const byName = new Map(columns.map((column) => [column.name, column]))
  const lookup = (name: unknown) => {
    const column = typeof name === 'string' ? byName.get(name) : undefined
    if (!column) throw new Error(`Unknown column "${String(name)}"`)
    return column
  }
  const { limit, offset } = pageBounds(input)

  const where = (input.filters ?? []).map((filter) => condition(filter, lookup(filter.column)))
  const order = (input.sort ?? []).map(
    (sort) => `${ident(lookup(sort.column).name)} ${sort.desc ? 'desc' : 'asc'}`,
  )

  const filtered = [
    `select *`,
    `from ${from}`,
    ...(where.length > 0 ? [`where ${where.join('\n  and ')}`] : []),
  ]
  const baseSql = [...filtered, ...(order.length > 0 ? [`order by ${order.join(', ')}`] : [])].join('\n')
  return {
    baseSql,
    sql: `${baseSql}\nlimit ${limit}${offset > 0 ? ` offset ${offset}` : ''}`,
    countSql: ['select count(*) as total', ...filtered.slice(1)].join('\n'),
    limit,
    offset,
  }
}

export function subquery(sql: string) {
  const body = stripTrailingSemicolons(sql).trim()
  if (!body) throw new Error('Write a SELECT query first')
  return `(\n${body}\n) as q`
}

export interface CatalogEntry {
  table: string
  rows: number | null
  columns: string[]
  profile?: TableProfile
}

export async function catalog(
  db: Warehouse,
  meta: MetaDatabase,
  options?: { profiles?: { mask: MaskSecrets; maskFingerprint?: () => Promise<string> } },
): Promise<CatalogEntry[]> {
  const tables = await db.tables({ bookkeeping: true })
  const stats = meta.tables.tables()
  const rowsByName = new Map(stats.map((s) => [s.name, s.rowCount]))
  const profiles = options?.profiles
    ? await tableProfiles(db, meta, tables, options.profiles.mask, options.profiles.maskFingerprint)
    : undefined
  return tables.map(({ schema, table, columns }) => {
    const name = `${schema}.${table}`
    const profile = profiles?.get(name)
    return {
      table: name,
      rows: rowsByName.get(name) ?? null,
      columns: columns.map((c) => `${c.name} ${c.type}`),
      ...(profile ? { profile } : {}),
    }
  })
}

export async function schema(db: Warehouse) {
  const tables = await db.tables()
  return Object.fromEntries(tables.map((t) => [`${t.schema}.${t.table}`, t.columns.map((c) => c.name)]))
}

async function tableColumns(db: Warehouse, table: string) {
  const dot = table.indexOf('.')
  if (dot < 1) throw new Error(`Unknown table "${table}"`)
  const schema = table.slice(0, dot)
  const name = table.slice(dot + 1)
  const [found] = await db.tables({ schema, table: name, bookkeeping: true })
  if (!found) throw new Error(`Unknown table "${table}"`)
  return {
    from: qualified(schema, name),
    columns: found.columns.map((c) => ({ name: c.name, kind: c.kind })),
  }
}

export type BrowseParams = Record<string, string | number | boolean>

export interface ParameterizedBrowse {
  sql: string
  params: BrowseParams
  columns?: { name: string; kind: ColumnKind }[]
}

const PARAM_TOKEN = /'(?:[^']|'')*'|\$(p\d+)\b/g

function paramSqlLiteral(value: string | number | boolean): string {
  if (typeof value === 'string') return literal(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Number.isFinite(value)) return String(value)
  throw new Error(`Cannot write "${String(value)}" as a SQL literal`)
}

function inlineBrowseParams(sql: string, params: BrowseParams | undefined): string {
  if (!params || Object.keys(params).length === 0) return sql
  return sql.replace(PARAM_TOKEN, (match, name: string | undefined) => {
    if (name === undefined) return match
    const value = Object.hasOwn(params, name) ? params[name] : undefined
    if (value === undefined) {
      throw new Error(`Parameter ${match} has no value`)
    }
    return paramSqlLiteral(value)
  })
}

function needsColumnSchema(input: BrowseInput) {
  return (input.filters?.length ?? 0) > 0 || (input.sort?.length ?? 0) > 0
}

async function resolveBrowseColumns(db: Warehouse, from: string, input: BrowseInput, params?: BrowseParams) {
  if (!needsColumnSchema(input)) return []
  return (await db.select(`select * from ${from} limit 0`, 0, params)).columns
}

async function browse(
  db: Warehouse,
  from: string,
  columns: { name: string; kind: ColumnKind }[],
  input: BrowseInput,
  params?: BrowseParams,
) {
  const query = compileBrowse(from, columns, input)
  const started = performance.now()
  const [page, count] = await Promise.all([
    db.select(query.sql, query.limit, params),
    db.select(query.countSql, 1, params),
  ])
  const total = Number(count.rows[0]?.total ?? 0)
  return {
    columns: page.columns,
    rows: truncateCells(page.rows, MAX_CELL_LENGTH),
    total,
    offset: query.offset,
    limit: query.limit,
    sql: inlineBrowseParams(query.sql, params),
    baseSql: inlineBrowseParams(query.baseSql, params),
    durationMs: Math.round(performance.now() - started),
  } satisfies BrowseResult
}

export async function tableRows(db: Warehouse, table: string, input: BrowseInput = {}) {
  const { from, columns } = await tableColumns(db, table)
  return browse(db, from, columns, input)
}

export async function runSql(db: Warehouse, sql: string, input: BrowseInput = {}) {
  await db.assertSelect(sql)
  const from = subquery(sql)
  const columns = await resolveBrowseColumns(db, from, input)
  return browse(db, from, columns, input, undefined)
}

export async function browseQuery(db: Warehouse, source: ParameterizedBrowse, input: BrowseInput = {}) {
  const from = subquery(source.sql)
  const columns = source.columns ?? (await resolveBrowseColumns(db, from, input, source.params))
  return browse(db, from, columns, input, source.params)
}
