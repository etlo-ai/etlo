import type { MaskSecrets } from '../shared/masking.ts'
import type { WidgetMetricDetails, WidgetMetricInfo } from '../shared/metrics.ts'
import type { BreakdownDef, ColumnConfig, ReferenceLine } from '../shared/types.ts'
import type { WidgetResolvedDisplay } from './compile/index.ts'

function collectMetricInfoTexts(details: WidgetMetricDetails, out: string[]) {
  out.push(details.compiledSql)
  for (const metric of details.metrics) {
    out.push(metric.label, metric.sql)
    if (metric.rows !== null) out.push(metric.rows)
    if (metric.description !== null) out.push(metric.description)
  }
}

function applyMaskedMetricInfo(details: WidgetMetricDetails, take: () => string): WidgetMetricDetails {
  const compiledSql = take()
  const metrics: WidgetMetricInfo[] = details.metrics.map((metric) => ({
    ...metric,
    label: take(),
    sql: take(),
    rows: metric.rows !== null ? take() : null,
    description: metric.description !== null ? take() : null,
  }))
  return { ...details, compiledSql, metrics }
}

function collectLabeledTexts(items: readonly { label?: string }[] | undefined, out: string[]) {
  for (const item of items ?? []) {
    if (item.label !== undefined) out.push(item.label)
  }
}

function collectColumnTexts(columns: Record<string, ColumnConfig> | undefined, out: string[]) {
  for (const col of Object.values(columns ?? {})) {
    if (col.label !== undefined) out.push(col.label)
    if (col.unit !== undefined) out.push(col.unit)
  }
}

function collectReferenceLineTexts(lines: readonly ReferenceLine[] | undefined, out: string[]) {
  for (const line of lines ?? []) {
    if (line.label !== undefined) out.push(line.label)
    if (typeof line.x === 'string') out.push(line.x)
  }
}

function collectResolvedTexts(resolved: WidgetResolvedDisplay, out: string[]) {
  out.push(resolved.title)
  if (resolved.unit !== undefined) out.push(resolved.unit)
  collectLabeledTexts(resolved.breakdowns, out)
  collectReferenceLineTexts(resolved.referenceLines, out)
  collectColumnTexts(resolved.columns, out)
}

function maskResolvedColumns(
  columns: Record<string, ColumnConfig>,
  take: () => string,
): Record<string, ColumnConfig> {
  const out: Record<string, ColumnConfig> = {}
  for (const [key, col] of Object.entries(columns)) {
    out[key] = {
      ...col,
      ...(col.label !== undefined ? { label: take() } : {}),
      ...(col.unit !== undefined ? { unit: take() } : {}),
    }
  }
  return out
}

function maskReferenceLine(line: ReferenceLine, take: () => string): ReferenceLine {
  const label = line.label !== undefined ? take() : undefined
  if (line.x !== undefined) {
    const x = typeof line.x === 'string' ? take() : line.x
    return label !== undefined ? { ...line, label, x } : { ...line, x }
  }
  return label !== undefined ? { ...line, label } : line
}

function applyMaskedResolved(resolved: WidgetResolvedDisplay, take: () => string): WidgetResolvedDisplay {
  const title = take()
  const unit = resolved.unit !== undefined ? take() : undefined
  const breakdowns: BreakdownDef[] | undefined = resolved.breakdowns?.map((entry) => ({
    ...entry,
    ...(entry.label !== undefined ? { label: take() } : {}),
  }))
  const referenceLines = resolved.referenceLines?.map((line) => maskReferenceLine(line, take))
  const columns = resolved.columns !== undefined ? maskResolvedColumns(resolved.columns, take) : undefined
  return {
    ...resolved,
    title,
    ...(unit !== undefined ? { unit } : {}),
    ...(breakdowns !== undefined ? { breakdowns } : {}),
    ...(referenceLines !== undefined ? { referenceLines } : {}),
    ...(columns !== undefined ? { columns } : {}),
  }
}

export async function maskedErrors<
  T extends { error: string | null; metricInfo?: WidgetMetricDetails; resolved?: WidgetResolvedDisplay },
>(items: T[], mask: MaskSecrets): Promise<T[]> {
  const texts: string[] = []
  for (const item of items) {
    if (item.error) texts.push(item.error)
    if (item.metricInfo) collectMetricInfoTexts(item.metricInfo, texts)
    if (item.resolved) collectResolvedTexts(item.resolved, texts)
  }
  if (texts.length === 0) return items
  const masked = await mask(texts)
  let index = 0
  const take = () => masked[index++] ?? ''
  return items.map((item) => {
    const error = item.error ? take() : item.error
    const metricInfo = item.metricInfo ? applyMaskedMetricInfo(item.metricInfo, take) : item.metricInfo
    const resolved = item.resolved ? applyMaskedResolved(item.resolved, take) : item.resolved
    if (error === item.error && metricInfo === item.metricInfo && resolved === item.resolved) return item
    return {
      ...item,
      error,
      ...(metricInfo !== undefined ? { metricInfo } : {}),
      ...(resolved !== undefined ? { resolved } : {}),
    }
  })
}

export async function maskedProblems(problems: Record<string, string>, mask: MaskSecrets) {
  const ids = Object.keys(problems)
  if (ids.length === 0) return {}
  const messages = await mask(ids.map((id) => problems[id] ?? ''))
  return Object.fromEntries(ids.map((id, index) => [id, messages[index] ?? '']))
}
