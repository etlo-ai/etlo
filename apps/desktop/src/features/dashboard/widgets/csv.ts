import type { Result } from '~/features/dashboard/widgets/chart-series'
import { sortRows, type TableSort } from '~/features/dashboard/widgets/table'
import type { WidgetDef } from '~/lib/engine'

const NEEDS_QUOTING = /[",\r\n]/
const UNSAFE_FILENAME = /[^a-zA-Z0-9._-]+/g

export function sanitizeFilename(name: string): string {
  const cleaned = name
    .trim()
    .replace(UNSAFE_FILENAME, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'widget' : cleaned
}

export function csvFilename(widgetId: string): string {
  return `${sanitizeFilename(widgetId)}.csv`
}

export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text: string
  if (value instanceof Date) {
    text = value.toISOString()
  } else if (typeof value === 'object') {
    text = JSON.stringify(value)
  } else {
    text = String(value)
  }
  if (!NEEDS_QUOTING.test(text)) return text
  return `"${text.replace(/"/g, '""')}"`
}

export function widgetCsv(
  widget: WidgetDef,
  result: Result,
  options?: { sorts?: readonly TableSort[] },
): string {
  const columns = widget.visible
    ? widget.visible.flatMap((name) => result.columns.filter((column) => column.name === name))
    : result.columns
  const rows = options?.sorts && options.sorts.length > 0 ? sortRows(result.rows, options.sorts) : result.rows
  const header = columns.map((column) => csvCell(widget.columns?.[column.name]?.label ?? column.name))
  const lines = [header.join(',')]
  for (const row of rows) {
    lines.push(columns.map((column) => csvCell(row[column.name])).join(','))
  }
  return lines.join('\r\n')
}

export function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.style.display = 'none'
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function downloadCsv(filename: string, content: string): void {
  downloadBlob(filename, new Blob([content], { type: 'text/csv;charset=utf-8' }))
}
