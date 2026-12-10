import { NUMBER_FILTER_OPS, TEXT_FILTER_OPS } from '../shared/filter-predicates.ts'
import type { DashboardFilter, FilterValue } from '../shared/types.ts'

export const FILTER_ID = /^[a-z][a-z0-9_]{0,62}$/
const FILTER_TYPES = ['date_range', 'select', 'text', 'number', 'grain'] as const
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g

interface ScannedFilterPlaceholder {
  id: string
  column: string | null
}

export function splitPlaceholderInner(inner: string) {
  const colon = inner.indexOf(':')
  const name = (colon < 0 ? inner : inner.slice(0, colon)).trim()
  const column = colon < 0 ? null : inner.slice(colon + 1).trim()
  const dot = name.indexOf('.')
  const id = dot < 0 ? name : name.slice(0, dot)
  const kind = dot < 0 ? null : name.slice(dot + 1)
  return { id, kind, column }
}

export function scanFilterPlaceholders(sql: string): ScannedFilterPlaceholder[] {
  if (!sql.includes('{{')) return []
  const found: ScannedFilterPlaceholder[] = []
  for (const match of sql.matchAll(PLACEHOLDER)) {
    const inner = match[1]
    if (inner === undefined) continue
    const { id, column } = splitPlaceholderInner(inner)
    if (!FILTER_ID.test(id) || id === 'breakdown') continue
    found.push({ id, column })
  }
  return found
}

export function followsProblem(grain: DashboardFilter, filters: DashboardFilter[]): string | null {
  const dateFilters = filters.filter((filter) => filter?.type === 'date_range')
  if (grain.follows === undefined) {
    if (dateFilters.length <= 1) return null
    const ids = dateFilters.map((filter) => filter.id).join(', ')
    return `with several date_range filters (${ids}), follows must name the one the auto grain resolves from`
  }
  const followed = filters.find((filter) => filter?.id === grain.follows)
  if (!followed) {
    return `follows must name a date_range filter of this dashboard; there is no filter "${grain.follows}"`
  }
  if (followed.type !== 'date_range') {
    return `follows must name a date_range filter; "${followed.id}" is a ${followed.type} filter`
  }
  return null
}

function isStaticSelectOption(option: unknown): boolean {
  if (typeof option === 'string') return true
  return (
    typeof option === 'object' && option !== null && typeof (option as { value?: unknown }).value === 'string'
  )
}

function selectFilterProblems(name: string, filter: DashboardFilter): string[] {
  const problems: string[] = []
  const options = filter.options
  const staticOk = Array.isArray(options) && options.every(isStaticSelectOption)
  if (!(typeof options === 'string' && options.trim()) && !staticOk) {
    problems.push(`${name}: options must be a SELECT (first column = value) or a list of values`)
  }
  return problems
}

function linkedOptionDeps(filters: readonly DashboardFilter[]): Map<string, string[]> {
  const known = new Set(
    filters.map((filter) => filter?.id).filter((id): id is string => typeof id === 'string'),
  )
  const deps = new Map<string, string[]>()
  for (const filter of filters) {
    if (!filter || filter.type !== 'select' || typeof filter.options !== 'string') continue
    const ids = new Set<string>()
    for (const placeholder of scanFilterPlaceholders(filter.options)) {
      if (known.has(placeholder.id)) ids.add(placeholder.id)
    }
    if (ids.size > 0) deps.set(filter.id, [...ids])
  }
  return deps
}

function canonicalCycleKey(cycle: readonly string[]): string {
  const nodes = cycle.slice(0, -1)
  let best = 0
  for (let i = 1; i < nodes.length; i++) {
    if ((nodes[i] ?? '') < (nodes[best] ?? '')) best = i
  }
  return [...nodes.slice(best), ...nodes.slice(0, best)].join('>')
}

function linkedFilterCycleProblems(filters: readonly DashboardFilter[]): string[] {
  const deps = linkedOptionDeps(filters)
  const problems: string[] = []
  for (const [id, parents] of deps) {
    if (parents.includes(id)) {
      problems.push(`Filter "${id}": options query cannot reference itself (${id} → ${id})`)
    }
  }
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []
  const seenCycles = new Set<string>()
  const visit = (id: string) => {
    state.set(id, 'visiting')
    stack.push(id)
    for (const parent of deps.get(id) ?? []) {
      if (parent === id) continue
      const parentState = state.get(parent)
      if (parentState === 'visiting') {
        const cycle = [...stack.slice(stack.indexOf(parent)), parent]
        const key = canonicalCycleKey(cycle)
        if (!seenCycles.has(key)) {
          seenCycles.add(key)
          problems.push(
            `Linked filters form a cycle (${cycle.join(' → ')}); remove one reference so filters only depend on upstream filters`,
          )
        }
      } else if (parentState === undefined && deps.has(parent)) {
        visit(parent)
      }
    }
    stack.pop()
    state.set(id, 'done')
  }
  for (const id of deps.keys()) {
    if (state.get(id) === undefined) visit(id)
  }
  return problems
}

function defaultOperatorProblem(name: string, filter: DashboardFilter): string | null {
  if (filter.defaultOperator === undefined) return null
  if (filter.type === 'text') {
    return (TEXT_FILTER_OPS as readonly string[]).includes(filter.defaultOperator)
      ? null
      : `${name}: defaultOperator must be one of ${TEXT_FILTER_OPS.join(', ')}`
  }
  if (filter.type === 'number') {
    return (NUMBER_FILTER_OPS as readonly string[]).includes(filter.defaultOperator)
      ? null
      : `${name}: defaultOperator must be one of ${NUMBER_FILTER_OPS.join(', ')}`
  }
  return `${name}: defaultOperator only applies to text and number filters`
}

function filterTypeFieldProblems(name: string, filter: DashboardFilter, all: DashboardFilter[]): string[] {
  const problems: string[] = []
  if (filter.type !== 'select' && (filter.multiple !== undefined || filter.options !== undefined)) {
    problems.push(`${name}: multiple and options only apply to select filters`)
  }
  if (filter.type !== 'grain' && filter.follows !== undefined) {
    problems.push(`${name}: follows only applies to grain filters`)
  }
  const opProblem = defaultOperatorProblem(name, filter)
  if (opProblem !== null) problems.push(opProblem)
  if (filter.type === 'grain') {
    const problem = followsProblem(filter, all)
    if (problem !== null) problems.push(`${name}: ${problem}`)
  }
  if (filter.type === 'select') problems.push(...selectFilterProblems(name, filter))
  return problems
}

function defaultValueProblem(
  filter: DashboardFilter,
  name: string,
  normalize: (filter: DashboardFilter, raw: unknown) => FilterValue,
): string | null {
  try {
    const fallback = normalize(filter, filter.default)
    if (filter.type === 'grain' && fallback === null) {
      return `${name}: needs a default grain: day, week, month, quarter, year or auto`
    }
    return null
  } catch (error) {
    return `${(error as Error).message} (default)`
  }
}

function singleFilterProblems(
  filter: DashboardFilter,
  all: DashboardFilter[],
  ids: Set<string>,
  normalize: (filter: DashboardFilter, raw: unknown) => FilterValue,
): string[] {
  const name = `Filter "${filter?.id}"`
  if (!filter || typeof filter.id !== 'string' || !FILTER_ID.test(filter.id)) {
    return [`${name}: id must be lowercase snake_case`]
  }
  const problems: string[] = []
  if (ids.has(filter.id)) problems.push(`${name}: duplicate id`)
  ids.add(filter.id)
  if (typeof filter.label !== 'string' || !filter.label.trim()) problems.push(`${name}: needs a label`)
  if (!FILTER_TYPES.includes(filter.type)) {
    problems.push(`${name}: type must be one of ${FILTER_TYPES.join(', ')}`)
    return problems
  }
  problems.push(...filterTypeFieldProblems(name, filter, all))
  const fallbackProblem = defaultValueProblem(filter, name, normalize)
  if (fallbackProblem !== null) problems.push(fallbackProblem)
  return problems
}

export function checkFilterDefinitions(
  filters: unknown,
  normalize: (filter: DashboardFilter, raw: unknown) => FilterValue,
): string[] {
  if (filters === undefined) return []
  if (!Array.isArray(filters)) return ['filters must be a list']
  const list = filters as DashboardFilter[]
  const ids = new Set<string>()
  return [
    ...list.flatMap((filter) => singleFilterProblems(filter, list, ids, normalize)),
    ...linkedFilterCycleProblems(list),
  ]
}
