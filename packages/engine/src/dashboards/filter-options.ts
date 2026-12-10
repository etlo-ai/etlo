import type { Day } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import { hashKey, type Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { RunClock, RunMoment } from '../shared/clock.ts'
import { DASHBOARD_QUERY_CONCURRENCY, mapBounded } from '../shared/concurrency.ts'
import type { DashboardDef, DashboardFilter } from '../shared/types.ts'
import { compileFilters, dummyFilterValues, type CompiledQuery, type FilterValues } from './filters.ts'
import type { FilterOptionsRequest, WidgetCache } from './widgets.ts'

interface FilterOption {
  value: string | null
  label: string
}

export interface FilterOptionEntry {
  options: FilterOption[]
  error: string | null
}

function selectOptionsFrom(result: {
  columns: { name: string }[]
  rows: Record<string, unknown>[]
}): FilterOption[] {
  const [valueColumn, labelColumn] = result.columns.map((c) => c.name)
  if (valueColumn === undefined) return []
  const displayColumn = labelColumn ?? valueColumn
  const options: FilterOption[] = []
  let sawNull = false
  for (const row of result.rows) {
    const raw = row[valueColumn]
    if (raw === null || raw === undefined) {
      if (sawNull) continue
      sawNull = true
      options.push({ value: null, label: '(none)' })
      continue
    }
    options.push({
      value: String(raw),
      label: String(row[displayColumn] ?? raw),
    })
  }
  return options
}

function staticFilterOptions(filter: DashboardFilter): FilterOptionEntry | null {
  if (Array.isArray(filter.options)) {
    return {
      options: filter.options.map((o) =>
        typeof o === 'string' ? { value: o, label: o } : { value: o.value, label: o.label ?? o.value },
      ),
      error: null,
    }
  }
  if (typeof filter.options !== 'string') return { options: [], error: 'No options defined' }
  return null
}

function buildFilterOptionsRequest(
  dashboard: DashboardDef,
  filter: DashboardFilter,
  values: FilterValues,
  revisions: ReadonlyMap<string, number>,
  moment: RunMoment,
  byId: ReadonlyMap<string, DashboardFilter>,
): FilterOptionsRequest {
  const rawSql = filter.options as string
  if (!rawSql.includes('{{') && !rawSql.includes('[[')) {
    return {
      dashboardId: dashboard.id,
      filterId: filter.id,
      sql: rawSql,
      revisions,
      timezone: moment.timezone,
    }
  }
  const compiled = compileFilters(rawSql, dashboard.filters, values, moment.today, {
    weekStart: moment.weekStart,
  })
  if (compiled.filters.length === 0) {
    return {
      dashboardId: dashboard.id,
      filterId: filter.id,
      sql: rawSql,
      revisions,
      timezone: moment.timezone,
    }
  }
  const readsDateRange = compiled.filters.some((id) => byId.get(id)?.type === 'date_range')
  const variant = hashKey([compiled.sql, compiled.params]).slice(0, 16)
  return {
    dashboardId: dashboard.id,
    filterId: filter.id,
    sql: compiled.sql,
    params: compiled.params,
    variant,
    today: readsDateRange ? moment.today : null,
    revisions,
    timezone: moment.timezone,
  }
}

export async function cachedFilterOptions(
  cache: Pick<WidgetCache, 'cachedFilterOptions'>,
  revisions: ReadonlyMap<string, number>,
  clock: RunClock,
  dashboard: DashboardDef,
  values: FilterValues = {},
): Promise<Record<string, FilterOptionEntry> | null> {
  const moment = clock()
  const allFilters = dashboard.filters ?? []
  const byId = new Map(allFilters.map((filter) => [filter.id, filter]))
  const selects = allFilters.filter((filter) => filter.type === 'select')
  const entries = await Promise.all(
    selects.map(async (filter): Promise<[string, FilterOptionEntry] | null> => {
      const immediate = staticFilterOptions(filter)
      if (immediate) return [filter.id, immediate]
      let request: FilterOptionsRequest
      try {
        request = buildFilterOptionsRequest(dashboard, filter, values, revisions, moment, byId)
      } catch {
        return null
      }
      const hit = await cache.cachedFilterOptions(request)
      return hit ? [filter.id, { options: selectOptionsFrom(hit), error: null }] : null
    }),
  )
  const result: Record<string, FilterOptionEntry> = {}
  for (const entry of entries) {
    if (entry === null) return null
    result[entry[0]] = entry[1]
  }
  return result
}

export async function filterOptions(
  cache: Pick<WidgetCache, 'filterOptions'>,
  revisionSource: Pick<Revisions, 'all'>,
  clock: RunClock,
  dashboard: DashboardDef,
  values: FilterValues = {},
): Promise<Record<string, FilterOptionEntry>> {
  const revisions = await revisionSource.all()
  const moment = clock()
  const allFilters = dashboard.filters ?? []
  const byId = new Map(allFilters.map((filter) => [filter.id, filter]))
  const selectFilters = allFilters.filter((filter) => filter.type === 'select')
  const entries = await mapBounded(
    selectFilters,
    DASHBOARD_QUERY_CONCURRENCY,
    async (filter): Promise<[string, FilterOptionEntry]> => {
      const immediate = staticFilterOptions(filter)
      if (immediate) return [filter.id, immediate]
      try {
        const request = buildFilterOptionsRequest(dashboard, filter, values, revisions, moment, byId)
        const outcome = await cache.filterOptions(request)
        if (!outcome.ok) return [filter.id, { options: [], error: outcome.error }]
        return [filter.id, { options: selectOptionsFrom(outcome.result), error: null }]
      } catch (error) {
        return [filter.id, { options: [], error: errorMessage(error) }]
      }
    },
  )
  return Object.fromEntries(entries)
}

async function checkOptionsSelect(
  db: Warehouse,
  sql: string,
  params?: CompiledQuery['params'],
  prefix?: string,
): Promise<string | null> {
  try {
    const result = await db.select(sql, 1_000, params)
    return result.columns.length === 0 ? 'The options query returns no columns' : null
  } catch (error) {
    const message = (error as Error).message
    return prefix ? `${prefix}: ${message}` : message
  }
}

function tryCompileOptions(
  sql: string,
  filters: DashboardDef['filters'],
  values: FilterValues,
  today: Day,
): { ok: true; compiled: CompiledQuery } | { ok: false; error: string } {
  try {
    return { ok: true, compiled: compileFilters(sql, filters, values, today) }
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
}

function sameCompiledQuery(a: CompiledQuery, b: CompiledQuery): boolean {
  return a.sql === b.sql && hashKey(a.params) === hashKey(b.params)
}

async function checkCompiledOptionsVariant(
  db: Warehouse,
  sql: string,
  filters: DashboardDef['filters'],
  values: FilterValues,
  today: Day,
  seen: readonly CompiledQuery[],
  prefix: string,
): Promise<{ problem: string | null; compiled: CompiledQuery | null }> {
  const compiled = tryCompileOptions(sql, filters, values, today)
  if (!compiled.ok) return { problem: compiled.error, compiled: null }
  if (seen.some((existing) => sameCompiledQuery(compiled.compiled, existing))) {
    return { problem: null, compiled: compiled.compiled }
  }
  const problem = await checkOptionsSelect(db, compiled.compiled.sql, compiled.compiled.params, prefix)
  return { problem, compiled: compiled.compiled }
}

export async function validateFilterOptions(
  db: Warehouse,
  sql: string,
  filters: DashboardDef['filters'],
  today: Day,
) {
  if (!sql.includes('{{') && !sql.includes('[[')) {
    return checkOptionsSelect(db, sql)
  }
  const populated = tryCompileOptions(sql, filters, dummyFilterValues(filters), today)
  if (!populated.ok) return populated.error
  const populatedProblem = await checkOptionsSelect(db, populated.compiled.sql, populated.compiled.params)
  if (populatedProblem !== null) return populatedProblem
  const emptyValues = Object.fromEntries(populated.compiled.filters.map((id) => [id, null]))
  const empty = await checkCompiledOptionsVariant(
    db,
    sql,
    filters,
    emptyValues,
    today,
    [populated.compiled],
    'With parent filters empty',
  )
  if (empty.problem !== null) return empty.problem
  const seen = empty.compiled ? [populated.compiled, empty.compiled] : [populated.compiled]
  const defaults = await checkCompiledOptionsVariant(
    db,
    sql,
    filters,
    {},
    today,
    seen,
    'With default filter values',
  )
  return defaults.problem
}
