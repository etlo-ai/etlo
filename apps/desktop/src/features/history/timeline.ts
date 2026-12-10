import type { HistoryEntry } from '~/lib/engine'
import { activeLocale } from '~/lib/formatting'

export type FileKind = HistoryEntry['files'][number]['kind']

export const KIND_FILTERS = ['dashboard', 'model', 'source', 'connector'] as const

export type KindFilter = (typeof KIND_FILTERS)[number] | 'all'

interface TimelineDay {
  label: string
  entries: HistoryEntry[]
}

export function kindsOf(entry: HistoryEntry) {
  const kinds = new Set<FileKind>(entry.files.map((file) => file.kind))
  const shown = KIND_FILTERS.filter((kind) => kinds.has(kind))
  if (shown.length === 0 && kinds.has('project')) return ['project' as const]
  return shown
}

export function filterEntries(entries: HistoryEntry[], filter: KindFilter) {
  if (filter === 'all') return entries
  return entries.filter((entry) => entry.files.some((file) => file.kind === filter))
}

export function countByKind(entries: HistoryEntry[]) {
  const counts: Record<KindFilter, number> = {
    all: entries.length,
    dashboard: 0,
    model: 0,
    source: 0,
    connector: 0,
  }
  for (const entry of entries) {
    for (const kind of kindsOf(entry)) {
      if (kind !== 'project') counts[kind] += 1
    }
  }
  return counts
}

function dayKey(ms: number) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
}

function dayLabel(ms: number, now: number) {
  if (dayKey(ms) === dayKey(now)) return 'Today'
  if (dayKey(ms) === dayKey(now - 86_400_000)) return 'Yesterday'
  const sameYear = new Date(ms).getFullYear() === new Date(now).getFullYear()
  const format = new Intl.DateTimeFormat(activeLocale(), {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: sameYear ? undefined : 'numeric',
  })
  return format.format(ms)
}

export function groupByDay(entries: HistoryEntry[], now = Date.now()) {
  const days: TimelineDay[] = []
  let current: { key: string; day: TimelineDay } | undefined
  for (const entry of entries) {
    const ms = Date.parse(entry.at)
    const key = dayKey(ms)
    if (current?.key !== key) {
      current = { key, day: { label: dayLabel(ms, now), entries: [] } }
      days.push(current.day)
    }
    current.day.entries.push(entry)
  }
  return days
}
