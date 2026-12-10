import { isOpenBucket, type Day } from '@etlo/calendar'
import type { Grain, QueryResult, WidgetDef } from '../shared/types.ts'
import type { CompiledQuery } from './filters.ts'

interface Bucketing {
  grain: Grain
  column: string | null
  x: string | null
}

function bucketColumn(result: QueryResult, bucketing: Bucketing) {
  const names = result.columns.map((column) => column.name)
  const named = [bucketing.column, bucketing.x].find((name) => name !== null && names.includes(name))
  return named ?? names[0]
}

export function dropOpenBucket(result: QueryResult, bucketing: Bucketing, today: Day): QueryResult {
  const column = bucketColumn(result, bucketing)
  if (column === undefined) return result
  const rows = result.rows.filter((row) => !isOpenBucket(row[column], bucketing.grain, today))
  return { columns: result.columns, rows }
}

interface TopN {
  x: string
  y: string
  limit: number
}

const OTHER_LABEL = 'Other'

const numberOf = (value: unknown) => (typeof value === 'number' ? value : null)

function keepTopN(result: QueryResult, topN: TopN): QueryResult {
  if (result.rows.length <= topN.limit) return result
  const ranked = result.rows
    .map((row, index) => ({ row, index, value: numberOf(row[topN.y]) }))
    .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity) || a.index - b.index)
  const kept = ranked
    .slice(0, topN.limit)
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.row)
  const rest = ranked.slice(topN.limit).reduce((sum, entry) => sum + (entry.value ?? 0), 0)
  const other: Record<string, unknown> = {}
  for (const column of result.columns) other[column.name] = null
  other[topN.x] = OTHER_LABEL
  other[topN.y] = rest
  return { columns: result.columns, rows: [...kept, other] }
}

export interface Shaping {
  openBucket?: Bucketing
  topN?: TopN
}

export function shapeRows(result: QueryResult, shaping: Shaping, today: Day): QueryResult {
  const closed = shaping.openBucket ? dropOpenBucket(result, shaping.openBucket, today) : result
  return shaping.topN ? keepTopN(closed, shaping.topN) : closed
}

function topNOf(widget: WidgetDef): TopN | undefined {
  const y = Array.isArray(widget.y) ? widget.y[0] : widget.y
  if (widget.limit === undefined || !widget.x || !y) return undefined
  return { x: widget.x, y, limit: widget.limit }
}

export function shapingOf(widget: WidgetDef, query: CompiledQuery): Shaping {
  const shaping: Shaping = {}
  if (widget.completePeriodsOnly && query.grain) {
    shaping.openBucket = { grain: query.grain, column: query.grainColumn, x: widget.x ?? null }
  }
  const topN = topNOf(widget)
  if (topN) shaping.topN = topN
  return shaping
}
