import { isPlainColumn, printLiveValue, type LiveValueRow, type WellFormedReference } from '@etlo/live-value'
import {
  showLiveValue,
  type LiveValueDashboard,
  type LiveValueShown,
} from '~/features/dashboard/text/live-value'
import type { BlockDef, WidgetDef } from '~/lib/engine'

type LiveValueChoiceRow = LiveValueRow | 'no-row-choice'

export interface LiveValueChoice {
  source: string
  label: string
  row: LiveValueChoiceRow
  shown: LiveValueShown
}

export interface LiveValueGroup {
  key: string
  title: string
  note: string | null
  choices: LiveValueChoice[]
}

interface ChoicesOn {
  dashboard: LiveValueDashboard
  nowMs: number
}

const isWidget = (block: BlockDef): block is WidgetDef => block.type !== 'text'

function choice(
  reference: WellFormedReference,
  label: string,
  row: LiveValueChoiceRow,
  on: ChoicesOn,
): LiveValueChoice {
  const source = printLiveValue(reference)
  return { source, label, row, shown: showLiveValue(source, on.dashboard, on.nowMs) }
}

function widgetGroup(widget: WidgetDef, on: ChoicesOn): LiveValueGroup {
  const group = { key: `widget:${widget.id}`, title: widget.title }
  const data = on.dashboard.results.find((r) => r.id === widget.id)
  if (data?.error) return { ...group, note: `Couldn't run: ${data.error}`, choices: [] }
  if (!data?.result) return { ...group, note: "Hasn't run yet", choices: [] }
  const columns = data.result.columns.map((c) => c.name).filter(isPlainColumn)
  const rows: readonly LiveValueChoiceRow[] =
    data.result.rows.length > 1 ? ['last', 'first'] : ['no-row-choice']
  const inRows = (reference: (row: LiveValueRow) => WellFormedReference, label: string) =>
    rows.map((row) => choice(reference(row === 'no-row-choice' ? 'last' : row), label, row, on))
  const fields = columns.flatMap((column) =>
    inRows((row) => ({ kind: 'column', widget: widget.id, column, row }), column),
  )
  const change = inRows((row) => ({ kind: 'change', widget: widget.id, row }), 'change')
  const comparison = choice({ kind: 'comparison', widget: widget.id }, 'comparison', 'no-row-choice', on)
  const readable = [...fields, ...change, comparison].filter((c) => c.shown.look !== 'broken')
  const choices = readable.filter(
    (c, at) => readable.findLastIndex((other) => other.source === c.source) === at,
  )
  return { ...group, note: null, choices }
}

function filterGroup(on: ChoicesOn): LiveValueGroup[] {
  if (on.dashboard.filters.length === 0) return []
  const choices = on.dashboard.filters.map(({ filter }) =>
    choice({ kind: 'filter', filter: filter.id }, filter.label, 'no-row-choice', on),
  )
  return [{ key: 'filters', title: 'Filters', note: null, choices }]
}

export function liveValueChoices(dashboard: LiveValueDashboard, nowMs: number): LiveValueGroup[] {
  const on = { dashboard, nowMs }
  const widgets = dashboard.blocks.filter(isWidget).map((widget) => widgetGroup(widget, on))
  return [...widgets, ...filterGroup(on)]
}

function matchesAll(terms: readonly string[], text: string) {
  const lower = text.toLowerCase()
  return terms.every((term) => lower.includes(term))
}

export function narrowLiveValueChoices(groups: readonly LiveValueGroup[], query: string): LiveValueGroup[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  return groups.flatMap((group) => {
    if (group.choices.length === 0) return matchesAll(terms, group.title) ? [group] : []
    const choices = group.choices.filter((c) =>
      matchesAll(terms, `${group.title} ${c.label} ${c.row === 'no-row-choice' ? '' : `${c.row} row`}`),
    )
    return choices.length === 0 ? [] : [{ ...group, choices }]
  })
}
