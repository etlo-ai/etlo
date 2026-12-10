import type { SelectFilterMode } from '~/features/dashboard/filters/filter-reading'
import type { SelectItemValue } from '~/lib/engine'

export const MAX_SELECT_VALUES = 100

export interface SelectOption {
  value: SelectItemValue
  label: string
  outsideFilter?: boolean
}

export interface PartitionedOptions {
  pinned: SelectOption[]
  rest: SelectOption[]
  all: SelectOption[]
}

export function selectOptionKey(value: SelectItemValue): string {
  return value === null ? '\0null' : `s:${value}`
}

function outsideSelectedOptions(
  options: readonly SelectOption[],
  selected: readonly SelectItemValue[] | undefined,
  query: string,
  optionsReady: boolean,
): SelectOption[] {
  if (!optionsReady || !selected || selected.length === 0) return []
  const available = new Set(options.map((option) => option.value))
  const seen = new Set<SelectItemValue>()
  const outside: SelectOption[] = []
  for (const value of selected) {
    if (available.has(value) || seen.has(value)) continue
    seen.add(value)
    const label = value === null ? '(none)' : value
    if (query && !label.toLowerCase().includes(query)) continue
    outside.push({ value, label, outsideFilter: true })
  }
  return outside
}

export function filterSelectOptions(
  options: readonly SelectOption[],
  search: string,
  settings: {
    multiple: boolean
    pinned: readonly SelectItemValue[]
    selected?: readonly SelectItemValue[]
    optionsReady?: boolean
  },
): PartitionedOptions {
  const query = search.trim().toLowerCase()
  const outside = outsideSelectedOptions(options, settings.selected, query, settings.optionsReady === true)
  const matched = query
    ? options.filter((option) => option.label.toLowerCase().includes(query))
    : [...options]
  if (!settings.multiple || settings.pinned.length === 0) {
    return { pinned: outside, rest: matched, all: [...outside, ...matched] }
  }
  const pinnedSet = new Set(settings.pinned)
  const pinned: SelectOption[] = [...outside]
  const rest: SelectOption[] = []
  for (const option of matched) {
    if (pinnedSet.has(option.value)) pinned.push(option)
    else rest.push(option)
  }
  return { pinned, rest, all: [...pinned, ...rest] }
}

export function unselectedMatchCount(
  matching: readonly SelectOption[],
  selected: readonly SelectItemValue[],
): number {
  const chosen = new Set(selected)
  let count = 0
  for (const option of matching) {
    if (!chosen.has(option.value)) count++
  }
  return count
}

export function selectAllMatching(
  selected: readonly SelectItemValue[],
  matching: readonly SelectOption[],
): SelectItemValue[] {
  const next = [...selected]
  const chosen = new Set(selected)
  for (const option of matching) {
    if (next.length >= MAX_SELECT_VALUES) break
    if (chosen.has(option.value)) continue
    chosen.add(option.value)
    next.push(option.value)
  }
  return next
}

export function parsePastedList(text: string): string[] | null {
  const parts = text
    .split(/[\r\n,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  return parts.length >= 2 ? parts : null
}

export interface PastedSelection {
  next: SelectItemValue[]
  matchedCount: number
  tokenCount: number
  capped: boolean
  summary: string
}

type LookupHit = { found: true; value: SelectItemValue } | { found: false }

function optionLookup(options: readonly SelectOption[]) {
  const byValue = new Map<string, string>()
  const byLabel = new Map<string, SelectItemValue>()
  for (const option of options) {
    if (option.value !== null) {
      const valueKey = option.value.trim().toLowerCase()
      if (!byValue.has(valueKey)) byValue.set(valueKey, option.value)
    }
    const labelKey = option.label.trim().toLowerCase()
    if (!byLabel.has(labelKey)) byLabel.set(labelKey, option.value)
  }
  return (token: string): LookupHit => {
    const key = token.toLowerCase()
    if (byValue.has(key)) return { found: true, value: byValue.get(key) as string }
    if (byLabel.has(key)) return { found: true, value: byLabel.get(key) ?? null }
    return { found: false }
  }
}

function pasteSummary(
  matchedCount: number,
  tokenCount: number,
  capped: boolean,
  mode: SelectFilterMode,
): string {
  if (matchedCount === 0) return 'No pasted values matched'
  const verb = mode === 'exclude' ? 'Excluded' : 'Selected'
  const base = `${verb} ${matchedCount} of ${tokenCount} pasted values`
  return capped ? `${base} (${MAX_SELECT_VALUES} max)` : base
}

export function applyPastedOptions(
  text: string,
  options: readonly SelectOption[],
  selected: readonly SelectItemValue[],
  mode: SelectFilterMode = 'include',
): PastedSelection | null {
  const items = parsePastedList(text)
  if (items === null) return null

  const lookup = optionLookup(options)
  const next = [...selected]
  const chosen = new Set(selected)
  let matchedCount = 0
  let capped = false

  for (const item of items) {
    const hit = lookup(item)
    if (!hit.found) continue
    if (chosen.has(hit.value)) {
      matchedCount++
      continue
    }
    if (next.length >= MAX_SELECT_VALUES) {
      capped = true
      continue
    }
    chosen.add(hit.value)
    next.push(hit.value)
    matchedCount++
  }

  return {
    next,
    matchedCount,
    tokenCount: items.length,
    capped,
    summary: pasteSummary(matchedCount, items.length, capped, mode),
  }
}
