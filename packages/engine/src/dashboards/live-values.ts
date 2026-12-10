import {
  inheritsWidgetFormat,
  liveValuesIn,
  liveValueState,
  type LiveValueNoValue,
  type LiveValueState,
} from '@etlo/live-value'
import type { MaskSecrets } from '../shared/masking.ts'
import type {
  Comparison,
  DashboardDef,
  DashboardFilter,
  FilterValue,
  ValueFormat,
  WidgetDef,
} from '../shared/types.ts'
import { filterDefault } from './filters.ts'
import { isWidget } from './layout.ts'
import type { WidgetResult } from './widgets.ts'

interface UnresolvedLiveValue {
  block: string
  liveValue: string
  missing: string
  validNames: string[]
}

type LiveValueFormat = ValueFormat | 'plain'

type LiveValueResolution =
  | { state: 'value'; value: unknown; format: LiveValueFormat }
  | {
      state: 'change'
      value: number
      previous: number
      format: LiveValueFormat
      comparison: Comparison | null
    }
  | { state: 'comparison'; kind: Comparison['kind']; from: string; to: string }
  | { state: 'filter'; value: FilterValue }
  | ({ state: 'no-value' } & LiveValueNoValue)

type ResolvedLiveValue = { block: string; liveValue: string } & LiveValueResolution

export type UnresolvedWritten = 'refuse' | 'report'

export interface LiveValueCheckOptions {
  mask: MaskSecrets
  written: readonly string[]
  unresolvedWritten: UnresolvedWritten
}

export interface LiveValueCheck {
  refusals: { widget: string; error: string }[]
  liveValues: ResolvedLiveValue[]
  unresolved: UnresolvedLiveValue[]
}

function columnFormat(widget: WidgetDef, result: WidgetResult, column: string): LiveValueFormat {
  const inherited = inheritsWidgetFormat(widget, result, column) ? widget.format : undefined
  return widget.columns?.[column]?.format ?? inherited ?? 'plain'
}

type State = LiveValueState<WidgetDef, WidgetResult, DashboardFilter>

function resolution(state: Exclude<State, { state: 'broken' }>): LiveValueResolution {
  switch (state.state) {
    case 'cell':
      return {
        state: 'value',
        value: state.value,
        format: columnFormat(state.widget, state.run, state.column),
      }
    case 'change': {
      const { value, previous, run } = state
      const format = columnFormat(state.widget, run, 'value')
      return { state: 'change', value, previous, format, comparison: run.comparison }
    }
    case 'comparison': {
      const { kind, from, to } = state.comparison
      return { state: 'comparison', kind, from, to }
    }
    case 'filter':
      return { state: 'filter', value: filterDefault(state.filter) }
    case 'no-value': {
      const { widget: _widget, ...noValue } = state
      return noValue
    }
  }
}

interface Found {
  block: string
  liveValue: string
  state: State
}

function unresolvedOf({ block, liveValue, state }: Found): UnresolvedLiveValue | null {
  if (state.state === 'broken') {
    return { block, liveValue, missing: state.missing, validNames: state.validNames }
  }
  if (state.state !== 'no-value' || (state.reason !== 'query-failed' && state.reason !== 'not-run')) {
    return null
  }
  const { title } = state.widget
  const missing =
    state.reason === 'query-failed'
      ? `${title} couldn't run, so ${liveValue} can't be checked: ${state.error}. Fix its query, and the live value is checked at the next save`
      : `${title} hasn't run, so ${liveValue} can't be checked yet; it is checked at the next save`
  return { block, liveValue, missing, validNames: [] }
}

async function masked(found: Found[], mask: MaskSecrets): Promise<Found[]> {
  const texts = found.map(({ state }) => {
    if (state.state === 'broken') return state.missing
    if (state.state === 'no-value' && state.reason === 'query-failed') return state.error
    return ''
  })
  const messages = await mask(texts)
  return found.map((item, index) => {
    const { state } = item
    const message = messages[index] ?? ''
    if (state.state === 'broken') return { ...item, state: { ...state, missing: message } }
    if (state.state === 'no-value' && state.reason === 'query-failed') {
      return { ...item, state: { ...state, error: message } }
    }
    return item
  })
}

export function liveValueWidgetIds(dashboard: DashboardDef): string[] {
  const ids = new Set<string>()
  for (const block of dashboard.blocks) {
    if (isWidget(block)) continue
    for (const { reference } of liveValuesIn(block.markdown)) {
      if ('widget' in reference) ids.add(reference.widget)
    }
  }
  return [...ids]
}

function foundIn(dashboard: DashboardDef, results: readonly WidgetResult[]): Found[] {
  const byId = new Map(results.map((result) => [result.id, result]))
  const widgets = dashboard.blocks.filter(isWidget).map((widget) => {
    const resolved = byId.get(widget.id)?.resolved
    return resolved ? { ...widget, ...resolved } : widget
  })
  const subject = { widgets, results, filters: dashboard.filters ?? [] }
  return dashboard.blocks.flatMap((block) =>
    isWidget(block)
      ? []
      : liveValuesIn(block.markdown).map(({ source, reference }) => ({
          block: block.id,
          liveValue: source,
          state: liveValueState(reference, subject),
        })),
  )
}

export async function checkLiveValues(
  dashboard: DashboardDef,
  results: readonly WidgetResult[],
  { mask, written, unresolvedWritten }: LiveValueCheckOptions,
): Promise<LiveValueCheck> {
  const found = await masked(foundIn(dashboard, results), mask)
  const refusing = (item: Found) => unresolvedWritten === 'refuse' && written.includes(item.block)
  const refusals = found.flatMap((item) =>
    refusing(item) && item.state.state === 'broken'
      ? [
          {
            widget: item.block,
            error: `The live value ${item.liveValue} doesn't resolve: ${item.state.missing}`,
          },
        ]
      : [],
  )
  const liveValues = found.flatMap(({ block, liveValue, state }): ResolvedLiveValue[] =>
    written.includes(block) && state.state !== 'broken' ? [{ block, liveValue, ...resolution(state) }] : [],
  )
  const unresolved = found.filter((item) => !refusing(item)).flatMap((item) => unresolvedOf(item) ?? [])
  return { refusals, liveValues, unresolved }
}
