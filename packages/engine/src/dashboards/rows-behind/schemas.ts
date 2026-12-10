import type { ComparisonKind, Grain } from '@etlo/calendar'
import { z } from 'zod'
import { LOCAL_TIME, LOCAL_WEEK_START } from '../../db/local-time.ts'
import { ident } from '../../db/sql.ts'
import type { QueryParam, QueryParams } from '../../shared/query-params.ts'
import type { QueryResult } from '../../shared/types.ts'
import { exploreCalculationSchema, exploreComparisonSchema } from '../explore-availability.ts'
import { filterValuesSchema } from '../filters.ts'

export const exploreValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

export const exploreNarrowingSchema = z.object({
  column: z.string(),
  value: exploreValueSchema,
})

const explorePointSchema = z
  .object({
    x: exploreValueSchema.optional(),
    series: exploreValueSchema.optional(),
    comparison: z.boolean().optional(),
  })
  .strict()

export type ExplorePoint = z.infer<typeof explorePointSchema>

export const exploreRowsRequestSchema = z.object({
  widgetId: z.string(),
  filters: filterValuesSchema.optional(),
  breakdown: z.string().nullable().optional(),
  narrowings: z.array(exploreNarrowingSchema).optional(),
  point: explorePointSchema.optional(),
  comparison: exploreComparisonSchema.nullable().optional(),
  calculation: exploreCalculationSchema.nullable().optional(),
  leg: z.string().optional(),
})

export type ExploreRowsRequest = z.infer<typeof exploreRowsRequestSchema>

export type NarrowingValue = string | number | boolean | null

export interface ExploreNarrowing {
  column: string
  value: NarrowingValue
}

export type NarrowablePart =
  | { kind: 'bucket'; column: string }
  | { kind: 'breakdown'; column: string }
  | { kind: 'column'; column: string }

export interface NarrowablePointParts {
  x: NarrowablePart | null
  series: NarrowablePart | null
  kpi: 'all' | 'last-bucket' | null
  rowsBehind: boolean
  comparisonRows: ComparisonKind | null
}

export const EMPTY_NARROWABLE: NarrowablePointParts = {
  x: null,
  series: null,
  kpi: null,
  rowsBehind: false,
  comparisonRows: null,
}

export interface CompiledNarrowings {
  narrowings: ExploreNarrowing[]
  where: string | undefined
  params: QueryParams
}

export interface PreparedRowsBehind {
  sql: string
  params: QueryParams
  columns: QueryResult['columns']
}

export interface ExploreRowsLeg {
  id: string
  label: string
  model: string
}

export interface ExploreRowsMeta {
  hasRows: boolean
  rowsColumns: string[]
  rowsLegs: ExploreRowsLeg[]
  narrowable: NarrowablePointParts
}

export type RowsTargetCheck =
  | { kind: 'ok' }
  | { kind: 'missing-x-declaration' }
  | {
      kind: 'missing-column'
      role: 'grain' | 'x' | 'series' | 'breakdown'
      column: string
      sourceRef: string
      available: string[]
    }

export type FirstPointProbe =
  | { kind: 'skipped' }
  | { kind: 'matched' }
  | { kind: 'no-rows'; pointLabel: string }
  | { kind: 'failed'; pointLabel: string; message: string }

export type ParamBinderFn = (value: QueryParam) => string

export function createParamBinder(start: number, params: QueryParams): ParamBinderFn {
  let count = start
  return (value) => {
    const name = `p${++count}`
    params[name] = value
    return `$${name}`
  }
}

export function columnPredicate(bind: ParamBinderFn, column: string, value: NarrowingValue): string {
  if (value === null) return `${ident(column)} IS NULL`
  return `${ident(column)} = ${bind(value)}`
}

export function strictBucketValue(column: string, value: NarrowingValue): string | null {
  if (value === null) return null
  if (typeof value !== 'string') {
    throw new Error(`Expected a timestamp value for bucket column "${column}"`)
  }
  return value
}

export function bucketPredicate(
  bind: ParamBinderFn,
  column: string,
  grain: Grain,
  value: string | null,
): string {
  const expr =
    grain === 'week'
      ? `${LOCAL_WEEK_START}(${LOCAL_TIME}(${ident(column)}))`
      : `date_trunc(${bind(grain)}, ${LOCAL_TIME}(${ident(column)}))`
  if (value === null) return `${expr} IS NULL`
  return `${expr} = CAST(${bind(value)} AS TIMESTAMP)`
}
