import { isWidget } from '~/features/dashboard/blocks'
import {
  filterReading,
  isFilterConditionValue,
  isSelectExclude,
  selectSummary,
} from '~/features/dashboard/filters/filter-reading'
import type { DashboardDef, DashboardFilter, FilterValue, WidgetData, WidgetDef } from '~/lib/engine'

export function filterReaders(
  definition: DashboardDef,
  results: readonly WidgetData[] | undefined,
  id: string,
): WidgetDef[] {
  const reading = new Set(results?.filter((result) => result.filters.includes(id)).map((result) => result.id))
  return definition.blocks.filter(isWidget).filter((widget) => reading.has(widget.id))
}

export function stopsFilteringNote(label: string, titles: readonly string[]) {
  if (titles.length === 0) return `No widget reads ${label}, so nothing on the dashboard changes.`
  const last = titles.at(-1)
  const names = titles.length === 1 ? last : `${titles.slice(0, -1).join(', ')} and ${last}`
  return `${names} will stop filtering by ${label}.`
}

export type DefaultEditorModel = { kind: 'plain'; text: string } | { kind: 'structured'; summary: string }

export function defaultEditorModel(filter: DashboardFilter): DefaultEditorModel {
  const value = filter.default
  if (value === undefined || value === null) return { kind: 'plain', text: '' }
  if (isSelectExclude(value)) return { kind: 'structured', summary: selectSummary(value, undefined) }
  if (isFilterConditionValue(value)) {
    return {
      kind: 'structured',
      summary: filterReading({ filter, value, labels: undefined, resolvedGrain: null, problem: null }).text,
    }
  }
  if (Array.isArray(value)) {
    if (value.some((item) => item === null)) {
      return { kind: 'structured', summary: selectSummary(value, undefined) }
    }
    return { kind: 'plain', text: value.join(', ') }
  }
  return { kind: 'plain', text: String(value) }
}

export function defaultFromText(
  filter: DashboardFilter,
  text: string,
): { value: FilterValue | undefined } | null {
  const trimmed = text.trim()
  if (filter.type === 'select' && filter.multiple) {
    const values = trimmed
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value !== '')
    return { value: values.length > 0 ? values : undefined }
  }
  if (trimmed === '') return { value: undefined }
  if (filter.type !== 'number') return { value: trimmed }
  const number = Number(trimmed)
  return Number.isFinite(number) ? { value: number } : null
}

function singleDefaultOf(current: FilterValue | undefined): FilterValue | undefined {
  if (isSelectExclude(current)) {
    const [first] = current.exclude
    return first === undefined ? undefined : { exclude: [first] }
  }
  if (Array.isArray(current)) {
    const [first] = current
    if (first === undefined) return undefined
    return first === null ? [null] : first
  }
  return current ?? undefined
}

export function multiplePatch(filter: DashboardFilter, multiple: boolean): Partial<DashboardFilter> {
  const current = filter.default
  if (!multiple) return { multiple: undefined, default: singleDefaultOf(current) }
  if (isSelectExclude(current) || Array.isArray(current)) return { multiple: true, default: current }
  return { multiple: true, default: typeof current === 'string' && current !== '' ? [current] : undefined }
}
