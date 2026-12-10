import { autoGrain, isOpenBucket, MONDAY, parsePeriod, type Day, type Grain } from '@etlo/calendar'
import type { SparklinePoint } from '~/features/dashboard/widgets/kpi-sparkline-store'
import type {
  DerivedMetricDef,
  MetricCatalog,
  MetricDef,
  MetricTimeInfo,
  Overview,
  Reader,
  UnreadableMetric,
} from '~/lib/engine'
import { formatValue } from '~/lib/format'

export const ALL_CATEGORIES = '__all__'
export const UNCATEGORIZED = '__uncategorized__'
export const DEFAULT_METRICS_PERIOD = 'last_90_days'
const CARD_GROUPING_THRESHOLD = 8

export const CREATE_METRIC_REQUEST =
  'Help me define a governed metric in metrics/. Which model and calculation should we start with?'

const CATEGORY_COLOR_TOKENS = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'] as const

const GRAIN_RANK: Record<Grain, number> = {
  day: 0,
  week: 1,
  month: 2,
  quarter: 3,
  year: 4,
}

export interface MetricCategoryOption {
  value: string
  label: string
  count: number
}

export interface MetricCardGroup {
  category: string | null
  label: string
  metrics: MetricDef[]
}

export interface FormattedReader {
  kindLabel: string
  title: string
  id: string
}

export interface MetricPulseData {
  value: number | null
  previous: number | null
  completeBucketSeries: number[]
  seriesPeriods: unknown[]
  seriesGrain: Grain | null
  lastMonth: number | null
  sql: string | null
}

export type TableSortColumn = 'usage' | 'name' | 'category'
export type SortDirection = 'asc' | 'desc'

export interface MetricTableSort {
  column: TableSortColumn
  direction: SortDirection
}

export function isDerivedMetricDef(metric: MetricDef): metric is DerivedMetricDef {
  return 'metrics' in metric
}

export function metricTimeOf(catalog: MetricCatalog, metricId: string): MetricTimeInfo {
  return catalog.time[metricId] ?? { kind: 'timeless' }
}

export function metricHasTime(time: MetricTimeInfo): boolean {
  return time.kind !== 'timeless'
}

function categoryKeyOf(metric: MetricDef): string | null {
  const trimmed = metric.category?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : null
}

export function orderedCategoryNames(metrics: readonly MetricDef[]): string[] {
  const names = new Set<string>()
  let hasUncategorized = false
  for (const metric of metrics) {
    const key = categoryKeyOf(metric)
    if (key === null) hasUncategorized = true
    else names.add(key)
  }
  const sorted = [...names].sort((a, b) => a.localeCompare(b))
  if (hasUncategorized) sorted.push('Uncategorized')
  return sorted
}

export function categoryColorToken(
  categories: readonly string[],
  category: string | undefined,
): (typeof CATEGORY_COLOR_TOKENS)[number] | null {
  const key = category?.trim()
  if (!key) return null
  const index = categories.indexOf(key)
  return index < 0 ? null : (CATEGORY_COLOR_TOKENS[index % CATEGORY_COLOR_TOKENS.length] ?? null)
}

export function categoryColor(categories: readonly string[], category: string | undefined): string {
  const token = categoryColorToken(categories, category)
  return token === null ? 'var(--muted-foreground)' : `var(--${token})`
}

export function metricCategories(metrics: readonly MetricDef[]): MetricCategoryOption[] {
  const counts = new Map<string, number>()
  let uncategorizedCount = 0
  for (const metric of metrics) {
    const key = categoryKeyOf(metric)
    if (key === null) uncategorizedCount++
    else counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  if (counts.size === 0) return []
  const options: MetricCategoryOption[] = [
    { value: ALL_CATEGORIES, label: 'All categories', count: metrics.length },
  ]
  for (const name of [...counts.keys()].sort((a, b) => a.localeCompare(b))) {
    options.push({ value: name, label: name, count: counts.get(name) ?? 0 })
  }
  if (uncategorizedCount > 0) {
    options.push({ value: UNCATEGORIZED, label: 'Uncategorized', count: uncategorizedCount })
  }
  return options
}

function matchesCategory(metric: MetricDef, category: string): boolean {
  if (category === ALL_CATEGORIES) return true
  const key = categoryKeyOf(metric)
  if (category === UNCATEGORIZED) return key === null
  return key === category
}

function searchableTerms(metric: MetricDef): string[] {
  const terms = [metric.id, metric.label, metric.sql]
  if (metric.description) terms.push(metric.description)
  if (metric.category) terms.push(metric.category)
  if (metric.synonyms) terms.push(...metric.synonyms)
  if (isDerivedMetricDef(metric)) {
    for (const [alias, legId] of Object.entries(metric.metrics)) {
      terms.push(alias, legId)
    }
  } else {
    terms.push(metric.model)
    if (metric.rows) terms.push(metric.rows)
  }
  return terms
}

function matchesQuery(metric: MetricDef, needle: string): boolean {
  if (needle === '') return true
  return searchableTerms(metric).some((term) => term.toLowerCase().includes(needle))
}

export function filterMetrics(metrics: readonly MetricDef[], search: string, category: string): MetricDef[] {
  const needle = search.trim().toLowerCase()
  return metrics.filter((metric) => matchesCategory(metric, category) && matchesQuery(metric, needle))
}

export function sortMetricsByCategory(
  metrics: readonly MetricDef[],
  categories: readonly string[],
): MetricDef[] {
  const rank = new Map(categories.map((name, index) => [name, index]))
  return [...metrics].sort((a, b) => {
    const aRank = rank.get(categoryKeyOf(a) ?? 'Uncategorized') ?? categories.length
    const bRank = rank.get(categoryKeyOf(b) ?? 'Uncategorized') ?? categories.length
    return aRank - bRank || a.label.localeCompare(b.label) || a.id.localeCompare(b.id)
  })
}

export function groupCardsByCategory(
  metrics: readonly MetricDef[],
  categories: readonly string[],
  activeCategory: string,
): MetricCardGroup[] {
  const ordered = sortMetricsByCategory(metrics, categories)
  if (ordered.length === 0) return []
  const distinct = new Set(ordered.map((metric) => categoryKeyOf(metric) ?? 'Uncategorized'))
  if (ordered.length <= CARD_GROUPING_THRESHOLD || activeCategory !== ALL_CATEGORIES || distinct.size < 2) {
    return [{ category: null, label: '', metrics: ordered }]
  }
  const byLabel = new Map<string, MetricDef[]>()
  for (const metric of ordered) {
    const label = categoryKeyOf(metric) ?? 'Uncategorized'
    const list = byLabel.get(label) ?? []
    list.push(metric)
    byLabel.set(label, list)
  }
  return [...byLabel.entries()].map(([label, items]) => ({
    category: label === 'Uncategorized' ? null : label,
    label,
    metrics: items,
  }))
}

function compareByTableColumn(
  a: MetricDef,
  b: MetricDef,
  readers: Readonly<Record<string, Reader[]>>,
  column: TableSortColumn,
): number {
  if (column === 'usage') return (readers[a.id]?.length ?? 0) - (readers[b.id]?.length ?? 0)
  if (column === 'category') {
    const aCat = categoryKeyOf(a) ?? 'Uncategorized'
    const bCat = categoryKeyOf(b) ?? 'Uncategorized'
    return aCat.localeCompare(bCat)
  }
  return a.label.localeCompare(b.label)
}

export function sortMetricsForTable(
  metrics: readonly MetricDef[],
  readers: Readonly<Record<string, Reader[]>>,
  sort: MetricTableSort,
): MetricDef[] {
  const sign = sort.direction === 'asc' ? 1 : -1
  return [...metrics].sort((a, b) => {
    const primary = compareByTableColumn(a, b, readers, sort.column)
    if (primary !== 0) return primary * sign
    return a.label.localeCompare(b.label) || a.id.localeCompare(b.id)
  })
}

export function sparkGrainForPeriod(period: string, today: Day): Grain {
  if (period === 'all_time') return 'month'
  const parsed = parsePeriod(period)
  if (parsed.kind === 'problem') return 'month'
  return autoGrain(parsed, today, MONDAY)
}

export function coarserDefaultGrain(grain: Grain, defaultGrain: Grain | undefined): Grain | null {
  if (defaultGrain === undefined) return null
  return GRAIN_RANK[defaultGrain] > GRAIN_RANK[grain] ? defaultGrain : null
}

export function withoutOpenBucket(
  rows: readonly Record<string, unknown>[],
  grain: Grain,
  today: Day,
): readonly Record<string, unknown>[] {
  const last = rows.at(-1)
  if (!last) return rows
  return isOpenBucket(last.period, grain, today) ? rows.slice(0, -1) : rows
}

export function extractNumericSeries(
  rows: readonly Record<string, unknown>[],
  grain: Grain,
  today: Day,
): { values: number[]; periods: unknown[] } {
  const complete = withoutOpenBucket(rows, grain, today)
  const values: number[] = []
  const periods: unknown[] = []
  for (const row of complete) {
    if (typeof row.value !== 'number' || !Number.isFinite(row.value)) continue
    values.push(row.value)
    periods.push(row.period)
  }
  return { values, periods }
}

export function needsCoarserSeries(
  rows: readonly Record<string, unknown>[] | undefined,
  grain: Grain,
  today: Day,
  defaultGrain: Grain | undefined,
): boolean {
  if (!rows || coarserDefaultGrain(grain, defaultGrain) === null) return false
  const complete = withoutOpenBucket(rows, grain, today)
  if (complete.length === 0) return false
  const numericCount = complete.filter(
    (row) => typeof row.value === 'number' && Number.isFinite(row.value),
  ).length
  if (numericCount * 2 < complete.length) return true
  return (grain === 'day' || grain === 'week') && numericCount <= 3
}

const MIN_RELATIVE_SPARK_SPAN = 0.1

export function metricSparklinePoints(
  values: readonly number[],
  width: number,
  height: number,
  padding: number,
): SparklinePoint[] {
  if (values.length === 0) return []
  const plotWidth = Math.max(0, width - padding * 2)
  const plotHeight = Math.max(0, height - padding * 2)
  const min = Math.min(...values)
  const max = Math.max(...values)
  const rawSpan = max - min
  const scale = Math.max(Math.abs(min), Math.abs(max))
  const span = Math.max(rawSpan, scale * MIN_RELATIVE_SPARK_SPAN)
  const center = (min + max) / 2
  const top = center + span / 2
  return values.map((value, i) => {
    const ratio = values.length === 1 ? 0.5 : i / (values.length - 1)
    const x = padding + ratio * plotWidth
    const y = span === 0 ? padding + plotHeight / 2 : padding + ((top - value) / span) * plotHeight
    return { x, y }
  })
}

export function formatMetricValue(metric: MetricDef, value: number | null, compact = metric.compact): string {
  return formatValue(value, {
    format: metric.format,
    compact,
    decimals: metric.decimals,
    unit: metric.unit,
  })
}

export function targetProgress(
  metric: MetricDef,
  pulse: MetricPulseData,
  hasTime: boolean,
): { share: number; hit: boolean } | null {
  const observed = hasTime ? pulse.lastMonth : pulse.value
  if (metric.target === undefined || observed === null || metric.target === 0) return null
  const share = observed / metric.target
  return { share, hit: metric.lowerIsBetter ? share <= 1 : share >= 1 }
}

export function metricDefinitionSql(metric: MetricDef, time: MetricTimeInfo): string {
  if (isDerivedMetricDef(metric)) {
    const legs = Object.entries(metric.metrics).map(([alias, id]) => `  ${alias} = ${id}`)
    return [metric.sql, '', 'where', ...legs].join('\n')
  }
  const lines = ['SELECT', `  ${metric.sql} AS value`, `FROM models.${metric.model}`]
  if (metric.rows) lines.push(`WHERE ${metric.rows}`)
  if (time.kind === 'column') lines.push(`-- dated by ${time.column}`)
  return lines.join('\n')
}

export function editMetricPrompt(metric: MetricDef): string {
  const details = [`Edit metric "${metric.label}" (${metric.id}).`]
  if (isDerivedMetricDef(metric)) {
    const legs = Object.entries(metric.metrics)
      .map(([alias, id]) => `${alias} = ${id}`)
      .join(', ')
    details.push(`Derived metric combining ${legs} with expression \`${metric.sql}\`.`)
  } else {
    const rowsClause = metric.rows ? ` (rows: \`${metric.rows}\`)` : ''
    details.push(`Single-model metric on models.${metric.model} with SQL \`${metric.sql}\`${rowsClause}.`)
  }
  details.push('What would you like to change?')
  return details.join(' ')
}

export function fixUnreadableMetricPrompt(entry: UnreadableMetric): string {
  return `Fix unreadable metric metrics/${entry.id}.json. Current error: ${entry.problem}`
}

export function formatReaderLabel(
  reader: Reader,
  dashboards: readonly Pick<Overview['dashboards'][number], 'id' | 'title'>[],
  metrics: readonly Pick<MetricDef, 'id' | 'label'>[],
): FormattedReader {
  if (reader.kind === 'dashboard') {
    const dashboard = dashboards.find((entry) => entry.id === reader.id)
    return { kindLabel: 'Dashboard', title: dashboard?.title ?? reader.id, id: reader.id }
  }
  if (reader.kind === 'metric') {
    const metric = metrics.find((entry) => entry.id === reader.id)
    return { kindLabel: 'Metric', title: metric?.label ?? reader.id, id: reader.id }
  }
  return { kindLabel: 'Model', title: `models.${reader.id}`, id: reader.id }
}
