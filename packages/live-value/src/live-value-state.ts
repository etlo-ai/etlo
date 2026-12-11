import { isPlainColumn, type LiveValueReference, type LiveValueRow } from './live-value'

export interface LiveValueWidget {
  id: string
  title: string
  type: string
  x?: string
  y?: string | readonly string[]
  series?: string
  format?: string
  columns?: Readonly<Record<string, { format?: string }>>
}

export interface LiveValueRun {
  id: string
  error: string | null
  result: { columns: readonly { name: string }[]; rows: readonly Record<string, unknown>[] } | null
  comparison: { from: string | null; to: string | null } | null
}

export interface LiveValueFilter {
  id: string
  type: string
}

export interface LiveValueSubject<
  W extends LiveValueWidget,
  R extends LiveValueRun,
  F extends LiveValueFilter,
> {
  widgets: readonly W[]
  results: readonly R[]
  filters: readonly F[]
}

export type LiveValueNoValue =
  | { reason: 'query-failed'; error: string }
  | { reason: 'not-run' }
  | { reason: 'no-rows' }
  | { reason: 'empty'; column: string; row: LiveValueRow }
  | { reason: 'earlier-zero' }
  | { reason: 'all-time'; of: 'change' | 'comparison' }

type Ran<R extends LiveValueRun> = R & { result: NonNullable<R['result']> }

export type LiveValueState<W extends LiveValueWidget, R extends LiveValueRun, F extends LiveValueFilter> =
  | { state: 'cell'; widget: W; run: Ran<R>; column: string; value: unknown }
  | { state: 'change'; widget: W; run: Ran<R>; value: number; previous: number }
  | {
      state: 'comparison'
      widget: W
      comparison: NonNullable<R['comparison']> & { from: string; to: string }
    }
  | { state: 'filter'; filter: F }
  | ({ state: 'no-value'; widget: W } & LiveValueNoValue)
  | { state: 'broken'; missing: string; validNames: string[] }

type Broken = Extract<LiveValueState<LiveValueWidget, LiveValueRun, LiveValueFilter>, { state: 'broken' }>

const CHANGE_COLUMNS = ['value', 'previous'] as const
const RESULT_CHANGE = 'change'
const RESULT_COMPARISON = 'comparison'
const DEFAULT_DATE_FILTER = 'period'

function names(list: readonly string[]) {
  if (list.length <= 1) return list.join('')
  return `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`
}

const isEmpty = (value: unknown) => value === null || value === undefined || value === ''

const hasRun = <R extends LiveValueRun>(run: R | undefined): run is Ran<R> => run?.result != null

const columnsOf = (run: LiveValueRun) => run.result?.columns.map((column) => column.name) ?? []

const hasColumn = (run: LiveValueRun, name: string) =>
  run.result?.columns.some((column) => column.name === name) ?? false

export function inheritsWidgetFormat(widget: LiveValueWidget, run: LiveValueRun, column: string) {
  if (widget.type === 'kpi') return true
  if (widget.type === 'table') return [widget.y ?? []].flat().includes(column)
  const x = widget.x ?? run.result?.columns[0]?.name
  return column !== x && column !== widget.series
}

function changesInPoints(widget: LiveValueWidget, run: LiveValueRun) {
  const inherited = inheritsWidgetFormat(widget, run, 'value') ? widget.format : undefined
  return (widget.columns?.value?.format ?? inherited) === 'percent'
}

class StateCheck<W extends LiveValueWidget, R extends LiveValueRun, F extends LiveValueFilter> {
  constructor(private readonly subject: LiveValueSubject<W, R, F>) {}

  state(reference: LiveValueReference): LiveValueState<W, R, F> {
    if (reference.kind === 'filter') return this.filter(reference.filter)
    if (!('widget' in reference)) return { state: 'broken', missing: reference.problem, validNames: [] }
    const widget = this.subject.widgets.find((candidate) => candidate.id === reference.widget)
    if (widget === undefined) return this.noWidget(reference.widget)
    const run = this.subject.results.find((result) => result.id === widget.id)
    if (reference.kind === 'malformed') {
      if (reference.unreadable === 'row') {
        return { state: 'broken', missing: reference.problem, validNames: [] }
      }
      return this.unreadableColumn(widget, run, reference.problem)
    }
    if (run?.error) return { state: 'no-value', widget, reason: 'query-failed', error: run.error }
    if (!hasRun(run)) return { state: 'no-value', widget, reason: 'not-run' }
    switch (reference.kind) {
      case 'column':
        return this.cell(widget, run, reference.column, reference.row)
      case 'change':
        if (hasColumn(run, RESULT_CHANGE)) return this.cell(widget, run, RESULT_CHANGE, reference.row)
        return this.change(widget, run, reference.row)
      case 'comparison':
        if (hasColumn(run, RESULT_COMPARISON)) return this.cell(widget, run, RESULT_COMPARISON, 'last')
        return this.comparison(widget, run)
    }
  }

  private noWidget(id: string): Broken {
    const ids = this.subject.widgets.map((candidate) => candidate.id)
    const known = ids.length === 0 ? 'it has no widgets yet' : `its widgets are ${names(ids)}`
    return { state: 'broken', missing: `No widget "${id}" on this dashboard; ${known}`, validNames: ids }
  }

  private unreadableColumn(widget: W, run: R | undefined, problem: string): Broken {
    const readable = run === undefined ? [] : columnsOf(run).filter(isPlainColumn)
    const known =
      readable.length === 0
        ? ''
        : `; the columns of ${widget.title} a live value can read are ${names(readable)}`
    return { state: 'broken', missing: `${problem}${known}`, validNames: readable }
  }

  private row(run: Ran<R>, row: LiveValueRow) {
    const rows = run.result.rows
    return row === 'first' ? rows[0] : rows.at(-1)
  }

  private cell(widget: W, run: Ran<R>, column: string, row: LiveValueRow): LiveValueState<W, R, F> {
    if (!hasColumn(run, column)) {
      const columns = columnsOf(run)
      return {
        state: 'broken',
        missing: `${widget.title} has no column "${column}"; its columns are ${names(columns)}`,
        validNames: columns.filter(isPlainColumn),
      }
    }
    const cells = this.row(run, row)
    if (cells === undefined) return { state: 'no-value', widget, reason: 'no-rows' }
    const value = cells[column]
    if (isEmpty(value)) return { state: 'no-value', widget, reason: 'empty', column, row }
    return { state: 'cell', widget, run, column, value }
  }

  private isAllTimeChange(run: Ran<R>): boolean {
    return run.comparison !== null && run.comparison.from === null && hasColumn(run, 'value')
  }

  private change(widget: W, run: Ran<R>, row: LiveValueRow): LiveValueState<W, R, F> {
    if (this.isAllTimeChange(run)) {
      return { state: 'no-value', widget, reason: 'all-time', of: 'change' }
    }
    if (!CHANGE_COLUMNS.every((column) => hasColumn(run, column))) {
      const columns = columnsOf(run)
      return {
        state: 'broken',
        missing: `${widget.title} has no change: a change needs the columns ${names(CHANGE_COLUMNS)}, and its columns are ${names(columns)}`,
        validNames: columns.filter(isPlainColumn),
      }
    }
    const cells = this.row(run, row)
    if (cells === undefined) return { state: 'no-value', widget, reason: 'no-rows' }
    const empty = CHANGE_COLUMNS.find((column) => isEmpty(cells[column]))
    if (empty !== undefined) return { state: 'no-value', widget, reason: 'empty', column: empty, row }
    const { value, previous } = cells
    if (typeof value !== 'number' || typeof previous !== 'number') {
      return {
        state: 'broken',
        missing: `${widget.title}'s value and previous aren't both numbers, so they have no change; cast both to a number in its query (… ::double as value)`,
        validNames: [],
      }
    }
    if (previous === 0 && !changesInPoints(widget, run)) {
      return { state: 'no-value', widget, reason: 'earlier-zero' }
    }
    return { state: 'change', widget, run, value, previous }
  }

  private comparison(widget: W, run: R): LiveValueState<W, R, F> {
    const { comparison } = run
    if (comparison === null) {
      const compared = this.comparedWidgets()
      const others = compared.length === 0 ? '' : `, or read a widget that compares: ${names(compared)}`
      const period =
        this.subject.filters.find((filter) => filter.type === 'date_range')?.id ?? DEFAULT_DATE_FILTER
      return {
        state: 'broken',
        missing: `${widget.title}'s query compares with no period; write {{${period}.previous: <date column>}} or {{${period}.year_ago: <date column>}} in it${others}`,
        validNames: compared,
      }
    }
    const { from, to } = comparison
    if (from === null || to === null) {
      return { state: 'no-value', widget, reason: 'all-time', of: 'comparison' }
    }
    return { state: 'comparison', widget, comparison: { ...comparison, from, to } }
  }

  private comparedWidgets() {
    return this.subject.widgets
      .filter((widget) => {
        const run = this.subject.results.find((result) => result.id === widget.id)
        return run !== undefined && (run.comparison !== null || columnsOf(run).includes(RESULT_COMPARISON))
      })
      .map((widget) => widget.id)
  }

  private filter(id: string): LiveValueState<W, R, F> {
    const filter = this.subject.filters.find((candidate) => candidate.id === id)
    if (filter !== undefined) return { state: 'filter', filter }
    const ids = this.subject.filters.map((candidate) => candidate.id)
    const there =
      ids.length === 0
        ? 'it has no filters'
        : ids.length === 1
          ? `its only filter is ${ids[0]}`
          : `its filters are ${names(ids)}`
    const isWidgetId = this.subject.widgets.some((widget) => widget.id === id)
    const toWidget = isWidgetId ? `; ${id} is a widget, so name one of its columns: {{${id}.value}}` : ''
    return {
      state: 'broken',
      missing: `No filter "${id}" on this dashboard; ${there}${toWidget}`,
      validNames: ids,
    }
  }
}

export function liveValueState<W extends LiveValueWidget, R extends LiveValueRun, F extends LiveValueFilter>(
  reference: LiveValueReference,
  subject: LiveValueSubject<W, R, F>,
): LiveValueState<W, R, F> {
  return new StateCheck(subject).state(reference)
}
