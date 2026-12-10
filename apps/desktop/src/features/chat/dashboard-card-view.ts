import { formatDurationMs } from '~/features/data/sql/sql-diagnostics-model'
import type { AgentUIMessage } from '~/lib/engine'
import { plural } from '~/lib/format'

type Part = AgentUIMessage['parts'][number]
export type SaveDashboardPart = Extract<Part, { type: 'tool-save_dashboard' }>

type DashboardCardErrorTarget = { kind: 'label'; text: string } | { kind: 'code'; text: string }

export interface DashboardCardError {
  target: DashboardCardErrorTarget | null
  summary: string
  detail: string
}

interface DashboardCardBase {
  title: string
  summary: string | null
  widgets: string[]
  moreWidgets: number
}

export interface DashboardCardSuggestion {
  code: string
  where: string
  message: string
  fix: string
}

export type DashboardCardView =
  | (DashboardCardBase & { tone: 'building'; label: 'Building'; activeWidget: string | null })
  | (DashboardCardBase & { tone: 'checking'; label: 'Checking queries' })
  | (DashboardCardBase & {
      tone: 'saved'
      label: 'Saved'
      dashboardId: string
      timing: string | null
      suggestions: DashboardCardSuggestion[]
    })
  | (DashboardCardBase & { tone: 'stopped'; label: 'Stopped' })
  | (DashboardCardBase & { tone: 'refused'; label: 'Needs fixes'; errors: DashboardCardError[] })
  | (DashboardCardBase & { tone: 'failed'; label: 'Failed'; errorText: string })

export type DashboardCardTone = DashboardCardView['tone']

const MAX_SHOWN_WIDGETS = 6

function isBlockRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const SENTENCE_BREAK = /^[.!;]\s/

function nextQuoteState(quote: '"' | "'" | null, text: string, index: number): '"' | "'" | null {
  const ch = text[index]
  if (quote !== null) return ch === quote ? null : quote
  if (ch === '"') return '"'
  if (ch === "'" && !/\w/.test(text[index - 1] ?? '')) return "'"
  return null
}

function firstSentence(text: string): string {
  let quote: '"' | "'" | null = null
  for (let i = 0; i < text.length; i++) {
    const next = nextQuoteState(quote, text, i)
    if (next !== quote) {
      quote = next
      continue
    }
    if (quote === null && SENTENCE_BREAK.test(text.slice(i, i + 2))) return text.slice(0, i).trim()
  }
  return text.trim()
}

function summarizeError(raw: string): string {
  const withoutSqlLine = raw.replace(/\s+LINE\s+\d+:[\s\S]*$/i, '')
  const singleLine = withoutSqlLine.replaceAll(/\s+/g, ' ').trim()
  const withoutPrefix = singleLine.replace(/(^|:\s*)[A-Z][a-z]+(?: [A-Z][a-z]+)* Error:\s*/, '$1')
  const withoutColumns = withoutPrefix.replaceAll(/\s*\(rows selects:[^)]*\)/g, '')
  const cleaned = firstSentence(withoutColumns) || singleLine || raw.trim()
  return cleaned ? `${cleaned.charAt(0).toUpperCase()}${cleaned.slice(1)}` : ''
}

function labelLookup(items: unknown, labelField: 'title' | 'label'): Map<string, string | null> {
  const map = new Map<string, string | null>()
  if (!Array.isArray(items)) return map
  for (const item of items) {
    if (!isBlockRecord(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) continue
    if (map.has(id)) {
      map.set(id, null)
      continue
    }
    const label = typeof item[labelField] === 'string' ? item[labelField].trim() : ''
    map.set(id, label || null)
  }
  return map
}

function resolveTarget(
  id: string | undefined,
  labels: ReadonlyMap<string, string | null>,
): DashboardCardErrorTarget | null {
  if (!id) return null
  const label = labels.get(id)
  return label ? { kind: 'label', text: label } : { kind: 'code', text: id }
}

function formatError(
  entry: { widget?: string; filter?: string; error: string },
  widgetLabels: ReadonlyMap<string, string | null>,
  filterLabels: ReadonlyMap<string, string | null>,
): DashboardCardError {
  const target = resolveTarget(entry.widget, widgetLabels) ?? resolveTarget(entry.filter, filterLabels)
  return { target, summary: summarizeError(entry.error), detail: entry.error }
}

function widgetTitles(blocks: readonly unknown[]): string[] {
  const titles: string[] = []
  for (const block of blocks) {
    if (!isBlockRecord(block) || block.type === 'text') continue
    const title = typeof block.title === 'string' ? block.title.trim() : ''
    if (title) titles.push(title)
  }
  return titles
}

function widgetCount(blocks: readonly unknown[]): number {
  return blocks.filter(
    (block) => isBlockRecord(block) && typeof block.type === 'string' && block.type !== 'text',
  ).length
}

function summaryLine(widgets: number, filters: number): string | null {
  const parts = [
    widgets > 0 ? plural(widgets, 'widget') : null,
    filters > 0 ? plural(filters, 'filter') : null,
  ].filter((part) => part !== null)
  return parts.length > 0 ? parts.join(' · ') : null
}

function rawTitle(part: SaveDashboardPart): string {
  const candidate = part.input?.title
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : 'New dashboard'
}

function refusedErrors(
  input: SaveDashboardPart['input'],
  rawErrors: readonly { widget?: string; filter?: string; error: string }[],
): DashboardCardError[] {
  const widgetLabels = labelLookup(input?.blocks, 'title')
  const filterLabels = labelLookup(input?.filters, 'label')
  return rawErrors.map((entry) => formatError(entry, widgetLabels, filterLabels))
}

function savedTimingNote(
  output: Extract<Extract<SaveDashboardPart, { state: 'output-available' }>['output'], { saved: true }>,
): string | null {
  const slowest = output.cost?.widgets.slowest.find((entry) => entry.dashboard.id === output.dashboard)
  if (!slowest) return null
  if (typeof slowest.earlierQueryMs === 'number' && slowest.earlierQueryMs !== slowest.queryMs) {
    return `Slowest query · ${formatDurationMs(slowest.earlierQueryMs)} → ${formatDurationMs(slowest.queryMs)}`
  }
  return `Slowest query · ${formatDurationMs(slowest.queryMs)}`
}

function statusOf(
  base: DashboardCardBase,
  part: SaveDashboardPart,
  streaming: boolean,
  allTitles: readonly string[],
): DashboardCardView {
  if (part.state === 'output-error') {
    return { ...base, tone: 'failed', label: 'Failed', errorText: part.errorText }
  }
  if (part.state === 'output-available' && !part.preliminary) {
    if (!part.output.saved) {
      return {
        ...base,
        tone: 'refused',
        label: 'Needs fixes',
        errors: refusedErrors(part.input, part.output.errors),
      }
    }
    return {
      ...base,
      tone: 'saved',
      label: 'Saved',
      dashboardId: part.output.dashboard,
      timing: savedTimingNote(part.output),
      suggestions: part.output.lintWarnings ?? [],
    }
  }
  if (!streaming) return { ...base, tone: 'stopped', label: 'Stopped' }
  if (part.state === 'input-streaming') {
    const activeWidget = allTitles.length <= MAX_SHOWN_WIDGETS ? (allTitles.at(-1) ?? null) : null
    return { ...base, tone: 'building', label: 'Building', activeWidget }
  }
  return { ...base, tone: 'checking', label: 'Checking queries' }
}

export function dashboardCardView(part: SaveDashboardPart, streaming: boolean): DashboardCardView {
  const blocks: readonly unknown[] = Array.isArray(part.input?.blocks) ? part.input.blocks : []
  const filterCount = Array.isArray(part.input?.filters) ? part.input.filters.length : 0
  const allTitles = widgetTitles(blocks)
  const totalWidgets = Math.max(widgetCount(blocks), allTitles.length)
  const shownWidgets = allTitles.slice(0, MAX_SHOWN_WIDGETS)
  const moreWidgets =
    part.state === 'input-streaming'
      ? Math.max(0, totalWidgets - MAX_SHOWN_WIDGETS)
      : Math.max(0, totalWidgets - shownWidgets.length)
  const base: DashboardCardBase = {
    title: rawTitle(part),
    summary: summaryLine(totalWidgets, filterCount),
    widgets: shownWidgets,
    moreWidgets,
  }
  return statusOf(base, part, streaming, allTitles)
}
