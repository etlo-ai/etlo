import { dateLabel } from '~/features/dashboard/filters/grain'
import type { KeptValueChanges } from '~/lib/engine'
import { formatValue, plural } from '~/lib/format'

type KeptWidgetChange = KeptValueChanges['changed'][number]
type KeptChange = KeptWidgetChange['changes'][number]
type ColumnValueChange = Extract<KeptChange, { kind: 'values' }>['columns'][number]
type OtherCause = NonNullable<KeptWidgetChange['alsoMovedBy']>[number]

export interface CauseNames {
  sources: ReadonlyMap<string, string>
  dashboards: ReadonlyMap<string, string>
}

const NAMED_IN_LINE = 3

const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })

function causesText(causes: readonly OtherCause[], names: CauseNames): string {
  const synced: string[] = []
  const savedElsewhere: string[] = []
  const moments: string[] = []
  for (const cause of causes) {
    switch (cause.kind) {
      case 'sync':
        synced.push(names.sources.get(cause.source) ?? cause.source)
        break
      case 'dashboard-saved-elsewhere':
        savedElsewhere.push(`dashboard ${names.dashboards.get(cause.dashboard) ?? cause.dashboard}`)
        break
      case 'model-saved-elsewhere':
        savedElsewhere.push(`model ${cause.model}`)
        break
      case 'metric-saved-elsewhere':
        savedElsewhere.push(`metric ${cause.metric}`)
        break
      case 'clock':
        moments.push('a new hour or day began')
        break
      case 'project-timezone':
        moments.push('the project timezone changed')
        break
    }
  }
  return listed.format([
    ...(synced.length > 0 ? [`${listed.format(synced)} synced`] : []),
    ...moments,
    ...(savedElsewhere.length > 0 ? [`someone else saved ${listed.format(savedElsewhere)}`] : []),
  ])
}

export function othersMovedLine(changes: KeptValueChanges, names: CauseNames): string | null {
  const { widgets, causes } = changes.othersMoved
  if (widgets === 0) return null
  const moved = `${plural(widgets, 'other')} moved`
  return causes.length === 0 ? moved : `${moved} because ${causesText(causes, names)}`
}

export function alsoMovedNote(entry: KeptWidgetChange, names: CauseNames): string | null {
  const causes = entry.alsoMovedBy ?? []
  if (causes.length === 0) return null
  const text = causesText(causes, names)
  return causes.every((cause) => cause.kind === 'sync')
    ? `New data also arrived: ${text}`
    : `Also moved because ${text}`
}

const failsNow = (entry: KeptWidgetChange) => entry.changes.some((change) => change.kind === 'fails')

function nowFailing(changes: KeptValueChanges): string | null {
  const names = [
    ...changes.failingModels.map((model) => `model ${model.name}`),
    ...changes.changed.filter(failsNow).map((entry) => `"${entry.widget.title}"`),
  ]
  if (names.length === 0) return null
  const named = names.slice(0, NAMED_IN_LINE).join(', ')
  const rest = names.length - NAMED_IN_LINE
  return `Now failing: ${named}${rest > 0 ? ` and ${rest} more` : ''}`
}

const NOTHING_MOVED = 'no dashboard changed'

function dashboardsMoved(changes: KeptValueChanges): string {
  const titles = new Set(changes.changed.map((entry) => entry.dashboard.title))
  const [only] = titles
  if (titles.size === 1 && changes.notListed === 0) return ` on ${only}`
  return titles.size > 1 ? ` on ${titles.size} dashboards` : ''
}

function movedPart(changes: KeptValueChanges, failing: string | null): string | null {
  const changed = changes.changed.length + changes.notListed
  if (changed === 0) return failing === null ? NOTHING_MOVED : null
  return `${plural(changed, 'widget')} changed${dashboardsMoved(changes)}`
}

function checksPart(changes: KeptValueChanges): string | null {
  const { added = [], edited = [] } = changes.checkChanges ?? {}
  const parts = [
    added.length > 0 ? `added ${plural(added.length, 'check')}` : null,
    edited.length > 0 ? `changed ${plural(edited.length, 'check')}` : null,
  ]
  return parts.filter((part) => part !== null).join(' · ') || null
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

export function valueChangesLine(changes: KeptValueChanges): string {
  const failing = nowFailing(changes)
  const moved = movedPart(changes, failing)
  const checks = checksPart(changes)
  const stillFailing = changes.stillFailing > 0 ? `${changes.stillFailing} still failing` : null
  const parts =
    moved === NOTHING_MOVED && checks !== null
      ? [checks, moved, stillFailing]
      : [failing, moved, checks, stillFailing]
  return capitalized(parts.filter((part) => part !== null).join(' · '))
}

const COMPACT_FROM = 100_000

function valueText(
  value: unknown,
  change: ColumnValueChange,
  currency: string | undefined,
  compact: boolean,
) {
  if (typeof value === 'object' && value !== null) return JSON.stringify(value)
  return (
    dateLabel(value) ?? formatValue(value, { ...change.format, currency, ...(compact ? { compact } : {}) })
  )
}

function bothNumbers(change: ColumnValueChange): [number, number] | null {
  const { before, after } = change
  return typeof before === 'number' && typeof after === 'number' ? [before, after] : null
}

const signed = (amount: number, digits: number, unit: string) =>
  `${amount > 0 ? '+' : '−'}${formatValue(Math.abs(amount), { decimals: digits })}${unit}`

function deltaText(change: ColumnValueChange): string | null {
  const numbers = bothNumbers(change)
  if (!numbers) return null
  const [before, after] = numbers
  if (change.format.format === 'percent') {
    const points = (after - before) * 100
    return signed(points, Math.abs(points) < 10 ? 1 : 0, ' pt')
  }
  if (before === 0) return null
  const percent = ((after - before) / Math.abs(before)) * 100
  return signed(percent, Math.abs(percent) < 10 ? 1 : 0, '%')
}

function moveOf(change: ColumnValueChange): number | null {
  const numbers = bothNumbers(change)
  if (!numbers) return null
  const [before, after] = numbers
  if (before === 0) return Math.sign(after)
  return (after - before) / Math.abs(before)
}

function toneOf(move: number | null, lowerIsBetter: boolean): ChangeTone {
  if (move === null || move === 0) return 'flat'
  return move > 0 !== lowerIsBetter ? 'good' : 'bad'
}

function valueLine(change: ColumnValueChange, named: boolean, entry: KeptWidgetChange): ChangeLine {
  const { currency } = entry
  const numbers = bothNumbers(change)
  const compact = numbers !== null && Math.max(...numbers.map(Math.abs)) >= COMPACT_FROM
  const move = moveOf(change)
  return {
    kind: 'value',
    column: named ? change.column : null,
    before: valueText(change.before, change, currency, compact),
    after: valueText(change.after, change, currency, compact),
    delta: deltaText(change),
    move,
    tone: toneOf(move, entry.lowerIsBetter),
  }
}

const KPI_VALUE = 'value'

function columnsText(change: Extract<KeptChange, { kind: 'columns' }>) {
  const parts = [
    change.added.length > 0 ? `added ${change.added.join(', ')}` : null,
    change.removed.length > 0 ? `removed ${change.removed.join(', ')}` : null,
    change.renamed.length > 0
      ? `renamed ${change.renamed.map(({ before, after }) => `${before} → ${after}`).join(', ')}`
      : null,
  ]
  return `Columns: ${parts.filter((part) => part !== null).join(' · ')}`
}

const UNITS: Record<NonNullable<KeptWidgetChange['widgetType']>, [string, string]> = {
  kpi: ['row', 'rows'],
  bar: ['bar', 'bars'],
  waterfall: ['bar', 'bars'],
  line: ['point', 'points'],
  area: ['point', 'points'],
  pie: ['slice', 'slices'],
  funnel: ['step', 'steps'],
  table: ['row', 'rows'],
  pivot: ['row', 'rows'],
  scatter: ['point', 'points'],
  cohort: ['row', 'rows'],
}

function rowsLine(change: Extract<KeptChange, { kind: 'rows' }>, entry: KeptWidgetChange): ChangeLine {
  const [one, many] = UNITS[entry.widgetType ?? 'table']
  const unit = (count: number) => (count === 1 ? one : many)
  const changed = Math.max(change.onlyBefore, change.onlyAfter)
  const of = Math.max(change.rowsBefore, change.rowsAfter)
  const all = of === 1 ? `its ${one}` : `all ${of} ${many}`
  const share = changed === of ? all : `${changed} of ${of} ${unit(of)}`
  return {
    kind: 'rows',
    text: `${share} changed`,
    count:
      change.rowsBefore === change.rowsAfter
        ? null
        : `${change.rowsBefore} → ${change.rowsAfter} ${unit(change.rowsAfter)}`,
  }
}

type ChangeTone = 'good' | 'bad' | 'flat'

export type ChangeLine =
  | {
      kind: 'value'
      column: string | null
      before: string
      after: string
      delta: string | null
      move: number | null
      tone: ChangeTone
    }
  | { kind: 'rows'; text: string; count: string | null }
  | { kind: 'note'; text: string }
  | { kind: 'failure'; text: string }

function changeLine(change: KeptChange, entry: KeptWidgetChange): ChangeLine[] {
  switch (change.kind) {
    case 'values': {
      const own =
        entry.widgetType === 'kpi' ? change.columns.find((column) => column.column === KPI_VALUE) : undefined
      const shown = own ? [own] : change.columns
      return shown.map((column) => valueLine(column, shown.length > 1, entry))
    }
    case 'rows':
      return [rowsLine(change, entry)]
    case 'order':
      return [{ kind: 'note', text: 'Same rows, different order' }]
    case 'columns':
      return [{ kind: 'note', text: columnsText(change) }]
    case 'fails':
      return [{ kind: 'failure', text: `Fails: ${change.error}` }]
    case 'works-again':
      return [{ kind: 'note', text: 'Works again' }]
  }
}

export function changeLines(entry: KeptWidgetChange): ChangeLine[] {
  return entry.changes.flatMap((change) => changeLine(change, entry))
}

export function lineText(line: ChangeLine): string {
  switch (line.kind) {
    case 'value': {
      const values = `${line.before} → ${line.after}`
      return line.column === null ? values : `${line.column}: ${values}`
    }
    case 'rows': {
      const counted = `${line.text.charAt(0).toUpperCase()}${line.text.slice(1)}`
      return line.count === null ? counted : `${counted} · ${line.count}`
    }
    case 'note':
    case 'failure':
      return line.text
  }
}

export function changeTexts(entry: KeptWidgetChange): string[] {
  return changeLines(entry).map(lineText)
}

export interface DashboardChanges {
  dashboard: KeptWidgetChange['dashboard']
  widgets: KeptWidgetChange[]
}

export function byDashboard(changes: KeptValueChanges): DashboardChanges[] {
  const groups = new Map<string, DashboardChanges>()
  for (const entry of changes.changed) {
    const group = groups.get(entry.dashboard.id) ?? { dashboard: entry.dashboard, widgets: [] }
    group.widgets.push(entry)
    groups.set(entry.dashboard.id, group)
  }
  return [...groups.values()]
}

function addedAndRemoved(added: number, removed: number) {
  if (added === 0 && removed === 0) return null
  if (removed === 0) return `${plural(added, 'widget')} added`
  if (added === 0) return `${plural(removed, 'widget')} removed`
  return `${plural(added, 'widget')} added · ${removed} removed`
}

export function listCounts(changes: KeptValueChanges): string[] {
  const counts = [
    changes.notListed > 0
      ? `${changes.notListed} more ${changes.notListed === 1 ? 'widget' : 'widgets'} changed`
      : null,
    addedAndRemoved(changes.added, changes.removed),
    changes.stillFailing > 0 ? `${plural(changes.stillFailing, 'widget')} still failing` : null,
    changes.unchanged > 0 ? `${plural(changes.unchanged, 'widget')} unchanged` : null,
  ]
  return counts.filter((count) => count !== null)
}
