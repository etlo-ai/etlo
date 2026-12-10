import type { DashboardFilter, IgnoresFilters, WidgetDef } from './types.ts'

export function ignoresFiltersProblem(
  widget: Pick<WidgetDef, 'ignoresFilters'>,
  filters: readonly DashboardFilter[] | undefined,
): string | null {
  if (!Array.isArray(widget.ignoresFilters)) return null
  if (widget.ignoresFilters.length === 0) {
    return 'ignoresFilters must list at least one filter id, or leave ignoresFilters out'
  }
  const seen = new Set<string>()
  const known = new Set((filters ?? []).map((filter) => filter.id))
  for (const id of widget.ignoresFilters) {
    if (seen.has(id)) {
      return `ignoresFilters lists "${id}" more than once; name each filter once`
    }
    seen.add(id)
    if (!known.has(id)) {
      return known.size > 0
        ? `ignoresFilters names unknown filter "${id}"; this dashboard's filters are: ${[...known].join(', ')}`
        : `ignoresFilters names unknown filter "${id}"; add it to the dashboard's filters first`
    }
  }
  return null
}

export function normalizeIgnoresFilters(value: IgnoresFilters | undefined): IgnoresFilters {
  if (value === true) return true
  if (Array.isArray(value) && value.length > 0) return [...new Set(value)].sort()
  return false
}

export function ignoresAllFilters(value: IgnoresFilters | undefined): boolean {
  return value === true
}

export function hasIgnoredFilters(value: IgnoresFilters | undefined): boolean {
  return value === true || (Array.isArray(value) && value.length > 0)
}

export function isFilterIgnored(value: IgnoresFilters | undefined, filterId: string): boolean {
  return value === true || (Array.isArray(value) && value.includes(filterId))
}

export function stripIgnoredFilterValues<T extends Record<string, unknown>>(
  ignoresFilters: IgnoresFilters | undefined,
  values: T,
): T {
  if (ignoresFilters === true) return {} as T
  if (!Array.isArray(ignoresFilters) || ignoresFilters.length === 0) return values
  const ignored = new Set(ignoresFilters)
  const kept: Record<string, unknown> = {}
  let stripped = false
  for (const [key, val] of Object.entries(values)) {
    if (ignored.has(key)) stripped = true
    else kept[key] = val
  }
  return stripped ? (kept as T) : values
}

export function filterIgnoredIds(
  ignoresFilters: IgnoresFilters | undefined,
  filterIds: readonly string[],
): string[] {
  if (ignoresFilters === true) return []
  if (!Array.isArray(ignoresFilters) || ignoresFilters.length === 0) return [...filterIds]
  const ignored = new Set(ignoresFilters)
  return filterIds.filter((id) => !ignored.has(id))
}

export function pruneIgnoredFilter(
  ignoresFilters: IgnoresFilters | undefined,
  filterId: string,
): IgnoresFilters | undefined {
  if (!Array.isArray(ignoresFilters)) return ignoresFilters
  const next = ignoresFilters.filter((id) => id !== filterId)
  return next.length > 0 ? next : undefined
}
