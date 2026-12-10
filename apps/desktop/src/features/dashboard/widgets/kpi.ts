import { dateLabel, grainLabel, inferGrain } from '~/features/dashboard/filters/grain'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { textWidth } from '~/features/dashboard/text/text-fit'
import type { ValueFormat } from '~/lib/engine'
import { formatPoints, formatValue, type FormatOptions } from '~/lib/format'
import { activeDefaultCurrency, activeLocale } from '~/lib/formatting'

export const SPARKLINE_MIN_WIDTH = 112

export const ROOMY_KPI_WIDTH_PX = 280

export interface KpiTrendPoint {
  label: unknown
  value: number
}

export interface KpiReading {
  value: unknown
  previous: unknown
  trend: KpiTrendPoint[] | null
  goal: unknown
}

const RESERVED_KPI_COLUMNS = new Set(['value', 'previous', 'goal'])

export function kpiReading(result: Result, goal?: number): KpiReading {
  const last = result.rows.at(-1) ?? {}
  const labelColumn = result.columns.find((column) => !RESERVED_KPI_COLUMNS.has(column.name))?.name
  const trend =
    result.rows.length > 1
      ? result.rows.map((row) => ({
          label: labelColumn ? (row[labelColumn] ?? null) : null,
          value: Number(row.value),
        }))
      : null
  return { value: last.value, previous: last.previous, trend, goal: last.goal ?? goal }
}

export function kpiTrendLabels(trend: readonly KpiTrendPoint[]): (string | null)[] {
  const grain = inferGrain(trend.map((point) => point.label))
  return trend.map((point) => {
    if (point.label === null || point.label === undefined) return null
    if (grain !== null) return grainLabel(point.label, grain)
    return dateLabel(point.label) ?? String(point.label)
  })
}

const FULL_PRECISION_DIGITS = 20

function fullPrecisionOptions(format: ValueFormat, currency: string): Intl.NumberFormatOptions {
  const digits = { minimumFractionDigits: 0, maximumFractionDigits: FULL_PRECISION_DIGITS }
  switch (format) {
    case 'currency':
      return { style: 'currency', currency, ...digits }
    case 'percent':
      return { style: 'percent', ...digits }
    case 'number':
      return digits
  }
}

const fullPrecisionFormats = new Map<string, Intl.NumberFormat>()

function fullPrecisionFormat(locale: string, format: ValueFormat, currency: string) {
  const key = format === 'currency' ? `${locale}|${format}|${currency}` : `${locale}|${format}`
  let built = fullPrecisionFormats.get(key)
  if (!built) {
    built = new Intl.NumberFormat(locale, fullPrecisionOptions(format, currency))
    fullPrecisionFormats.set(key, built)
  }
  return built
}

export function kpiCopyText(
  value: unknown,
  { format = 'number', currency, unit }: Pick<FormatOptions, 'format' | 'currency' | 'unit'> = {},
): string {
  if (value === null || value === undefined) return '—'
  if (typeof value !== 'number' || !Number.isFinite(value)) return String(value)
  const text = fullPrecisionFormat(activeLocale(), format, currency ?? activeDefaultCurrency()).format(value)
  return unit ? `${text} ${unit}` : text
}

export function kpiDeltaText(value: unknown, previous: unknown, options: FormatOptions): string | null {
  if (options.format === 'percent') return null
  if (typeof value !== 'number' || typeof previous !== 'number') return null
  const delta = value - previous
  const sign = delta < 0 ? '-' : '+'
  const magnitude = formatValue(Math.abs(delta), { ...options, compact: false })
  return `${sign}${magnitude}`
}

export function kpiChangeTooltip(
  change: KpiChange,
  delta: string | null,
  comparisonText: string | null,
  earlier: string | null,
): string {
  const suffix = comparisonText ? ` ${comparisonText}` : ''
  if (delta !== null) return `${change.text} (${delta})${suffix}`
  return `${change.text}${suffix}${earlier ? ` (${earlier})` : ''}`
}

export type KpiTone = 'good' | 'bad' | 'flat'

type Direction = 1 | -1 | 0

const directionOf = (delta: number): Direction => (delta > 0 ? 1 : delta < 0 ? -1 : 0)

export interface KpiChange {
  text: string
  tone: KpiTone
  direction: Direction
}

export function kpiChange(
  value: unknown,
  previous: unknown,
  { format, lowerIsBetter = false }: { format?: ValueFormat; lowerIsBetter?: boolean },
): KpiChange | null {
  if (typeof value !== 'number' || typeof previous !== 'number') return null
  let text: string
  let direction: Direction
  if (format === 'percent') {
    const points = (value - previous) * 100
    text = formatPoints(value - previous)
    direction = directionOf(points)
  } else {
    if (previous === 0) return null
    const relative = (value - previous) / Math.abs(previous)
    text = `${relative >= 0 ? '+' : ''}${formatValue(relative, { format: 'percent' })}`
    direction = directionOf(relative)
  }
  const welcome = (direction === 1) !== lowerIsBetter
  const tone = direction === 0 ? 'flat' : welcome ? 'good' : 'bad'
  return { text, tone, direction }
}

// Tailwind: text-xs, the comparison's size, is 12px.
const LABEL_SIZE = 12
const BADGE_FONT_PX = 11
const MONO_DIGIT_EM = 0.6
const BADGE_ARROW_PX = 12
const BADGE_PADDING_PX = 12
const BADGE_GAP_PX = 6
const BADGE_CHAR_PX = MONO_DIGIT_EM * BADGE_FONT_PX
const BADGE_CHROME_PX = BADGE_ARROW_PX + BADGE_PADDING_PX + BADGE_GAP_PX

export function kpiChangeLabel(wordings: readonly string[], badge: string, width: number): string | null {
  if (width <= 0) return wordings[0] ?? null
  const room = width - badge.length * BADGE_CHAR_PX - BADGE_CHROME_PX
  return wordings.find((wording) => textWidth(wording, LABEL_SIZE) <= room) ?? null
}

export interface KpiProgress {
  share: number
  bar: number
  tone: KpiTone
}

export function kpiProgress(
  value: unknown,
  goal: unknown,
  { lowerIsBetter = false }: { lowerIsBetter?: boolean } = {},
): KpiProgress | null {
  if (typeof value !== 'number' || typeof goal !== 'number' || goal <= 0) return null
  const share = value / goal
  return { share, bar: Math.min(1, Math.max(0, share)), tone: goalTone(share, lowerIsBetter) }
}

function goalTone(share: number, lowerIsBetter: boolean): KpiTone {
  if (lowerIsBetter) return share > 1 ? 'bad' : 'flat'
  return share >= 1 ? 'good' : 'flat'
}

const TEXT_3XL_PX = 30
const TEXT_2XL_PX = 24
const TEXT_XL_PX = 20
const FULL_SIZES_PX = [TEXT_3XL_PX, TEXT_2XL_PX] as const
const SMALLEST_SIZE_PX = TEXT_XL_PX
const COMPACT_SIZES_PX = [...FULL_SIZES_PX, SMALLEST_SIZE_PX]

export interface KpiFit {
  text: string
  fontSizePx: number
}

export function kpiFit(full: string, short: string, width: number, compact?: boolean): KpiFit {
  const first = compact === true ? short : full
  const fallback = compact === false ? full : short
  if (width <= 0) return { text: first, fontSizePx: FULL_SIZES_PX[0] }
  const firstSize = FULL_SIZES_PX.find((size) => textWidth(first, size) <= width)
  if (firstSize !== undefined) return { text: first, fontSizePx: firstSize }
  const fallbackSize = COMPACT_SIZES_PX.find((size) => textWidth(fallback, size) <= width) ?? SMALLEST_SIZE_PX
  return { text: fallback, fontSizePx: fallbackSize }
}
