import type { TableStyle } from '~/lib/engine'

export interface SparklineStats {
  start: number
  end: number
  min: number
  max: number
  count: number
}

interface SparklinePoint {
  x: number
  y: number
}

export interface SparklineGeometry {
  points: SparklinePoint[]
  path: string
  end: SparklinePoint
}

function parseNumericElement(item: unknown): number | null {
  if (typeof item === 'number') return Number.isFinite(item) ? item : null
  if (typeof item !== 'string') return null
  const token = item.trim()
  if (token === '') return null
  const value = Number(token)
  return Number.isFinite(value) ? value : null
}

function extractArrayNumbers(items: readonly unknown[]): number[] | null {
  const numbers: number[] = []
  for (const item of items) {
    if (item === null || item === undefined) continue
    const value = parseNumericElement(item)
    if (value === null) return null
    numbers.push(value)
  }
  return numbers.length > 0 ? numbers : null
}

function parseJsonArray(text: string): number[] | null {
  try {
    const parsed: unknown = JSON.parse(text)
    return Array.isArray(parsed) ? extractArrayNumbers(parsed) : null
  } catch {
    return null
  }
}

function parseCommaList(text: string): number[] | null {
  const parts = text.split(',')
  if (parts.length < 2) return null
  const numbers: number[] = []
  for (const raw of parts) {
    const token = raw.trim()
    if (token === '') return null
    const value = Number(token)
    if (!Number.isFinite(value)) return null
    numbers.push(value)
  }
  return numbers
}

export function parseSparklineValues(value: unknown): number[] | null {
  if (Array.isArray(value)) return extractArrayNumbers(value)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) return parseJsonArray(trimmed)
  if (trimmed.includes(',')) return parseCommaList(trimmed)
  return null
}

export function sparklineStats(values: readonly number[]): SparklineStats | null {
  const first = values[0]
  const last = values[values.length - 1]
  if (first === undefined || last === undefined) return null
  let min = first
  let max = first
  for (let i = 1; i < values.length; i++) {
    const v = values[i]
    if (v === undefined) continue
    if (v < min) min = v
    if (v > max) max = v
  }
  return { start: first, end: last, min, max, count: values.length }
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100
}

export function sparklineGeometry(
  values: readonly number[],
  width = 64,
  height = 20,
  pad = 2,
): SparklineGeometry | null {
  const stats = sparklineStats(values)
  if (!stats) return null
  if (values.length === 1) {
    const center = { x: roundCoord(width / 2), y: roundCoord(height / 2) }
    return { points: [center], path: '', end: center }
  }
  const innerWidth = width - pad * 2
  const innerHeight = height - pad * 2
  const span = stats.max - stats.min
  const step = innerWidth / (values.length - 1)
  const points: SparklinePoint[] = values.map((v, i) => ({
    x: roundCoord(pad + i * step),
    y: roundCoord(span === 0 ? height / 2 : pad + (1 - (v - stats.min) / span) * innerHeight),
  }))
  const end = points[points.length - 1] ?? { x: pad, y: height / 2 }
  const path = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x} ${p.y}`).join(' ')
  return { points, path, end }
}

const SAMPLE_ROWS = 20

export function canSparklineColumn(
  column: { name: string; type: string },
  style: TableStyle | undefined,
  rows: readonly Record<string, unknown>[],
): boolean {
  if (style === 'sparkline' || column.type.includes('[')) return true
  let checked = 0
  for (let i = 0; i < rows.length && checked < SAMPLE_ROWS; i++) {
    const value = rows[i]?.[column.name]
    if (value === null || value === undefined) continue
    checked++
    if (parseSparklineValues(value) !== null) return true
  }
  return false
}
