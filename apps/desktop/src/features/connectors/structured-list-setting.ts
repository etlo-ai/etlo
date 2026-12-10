import { listText, parseList } from '~/lib/list-setting'
import type { ConfigField } from './setup-progress'

export type StructuredListSubField = NonNullable<ConfigField['fields']>[number]
export type StructuredListEntryDraft = Record<string, string | boolean | string[]>
export type StructuredListDraftValue = string | boolean | string[]
export type StructuredListsMap = Record<string, StructuredListEntryDraft[]>

export function emptyStructuredEntry(field: ConfigField): StructuredListEntryDraft {
  const entry: StructuredListEntryDraft = {}
  for (const sub of field.fields ?? []) {
    if (sub.type === 'boolean') entry[sub.key] = sub.default ?? false
    else if (sub.type === 'list' && sub.options) entry[sub.key] = []
    else entry[sub.key] = ''
  }
  return entry
}

export function addStructuredEntry(lists: StructuredListsMap, field: ConfigField): StructuredListsMap {
  const existing = lists[field.key] ?? []
  return { ...lists, [field.key]: [...existing, emptyStructuredEntry(field)] }
}

export function removeStructuredEntry(
  lists: StructuredListsMap,
  key: string,
  index: number,
): StructuredListsMap {
  const existing = lists[key] ?? []
  return { ...lists, [key]: existing.filter((_, i) => i !== index) }
}

export function updateStructuredEntry(
  lists: StructuredListsMap,
  key: string,
  index: number,
  subKey: string,
  value: StructuredListDraftValue,
): StructuredListsMap | null {
  const existing = lists[key] ?? []
  const entry = existing[index]
  if (!entry) return null
  return { ...lists, [key]: existing.with(index, { ...entry, [subKey]: value }) }
}

export function activeStructuredListKeys(lists: StructuredListsMap): Set<string> {
  return new Set(
    Object.entries(lists)
      .filter(([, entries]) => entries.length > 0)
      .map(([key]) => key),
  )
}

function savedSubFieldDraft(sub: StructuredListSubField, raw: unknown): StructuredListDraftValue {
  if (sub.type === 'boolean') return typeof raw === 'boolean' ? raw : (sub.default ?? false)
  if (sub.type === 'list' && sub.options) return Array.isArray(raw) ? raw.map(String) : []
  if (sub.type === 'list') return listText(raw)
  return raw === undefined || raw === null ? '' : String(raw)
}

export function draftEntriesFromSaved(field: ConfigField, saved: unknown): StructuredListEntryDraft[] {
  if (!Array.isArray(saved)) return []
  const subFields = field.fields ?? []
  return saved
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .map((item) =>
      Object.fromEntries(subFields.map((sub) => [sub.key, savedSubFieldDraft(sub, item[sub.key])])),
    )
}

function listSubValue(raw: StructuredListDraftValue | undefined) {
  const items = Array.isArray(raw) ? raw : parseList(String(raw ?? ''))
  return items.length > 0 ? items : undefined
}

function numberSubValue(raw: StructuredListDraftValue | undefined) {
  const text = String(raw ?? '').trim()
  return text === '' ? undefined : Number(text)
}

function stringSubValue(
  parentKey: string,
  sub: StructuredListSubField,
  raw: StructuredListDraftValue | undefined,
  collapsedOf?: (key: string) => { value: string } | null,
) {
  const typed = String(raw ?? '').trim()
  if (typed !== '') return typed
  if (!sub.options) return undefined
  const only = collapsedOf?.(`${parentKey}.${sub.key}`)?.value ?? ''
  return only === '' ? undefined : only
}

function subFieldConfigValue(
  parentKey: string,
  sub: StructuredListSubField,
  raw: StructuredListDraftValue | undefined,
  collapsedOf?: (key: string) => { value: string } | null,
): unknown {
  switch (sub.type) {
    case 'boolean':
      return Boolean(raw ?? sub.default ?? false)
    case 'list':
      return listSubValue(raw)
    case 'number':
      return numberSubValue(raw)
    case 'string':
      return stringSubValue(parentKey, sub, raw, collapsedOf)
  }
}

export function structuredListConfigValue(
  field: ConfigField,
  entries: readonly StructuredListEntryDraft[],
  collapsedOf?: (key: string) => { value: string } | null,
): Record<string, unknown>[] {
  const subFields = field.fields ?? []
  return entries.map((entry) => {
    const normalized: Record<string, unknown> = {}
    for (const sub of subFields) {
      const value = subFieldConfigValue(field.key, sub, entry[sub.key], collapsedOf)
      if (value !== undefined) normalized[sub.key] = value
    }
    return normalized
  })
}

function subFieldFilled(
  parentKey: string,
  sub: StructuredListSubField,
  raw: StructuredListDraftValue | undefined,
  collapsedOf?: (key: string) => { value: string } | null,
) {
  if (sub.type === 'boolean') return true
  const value = subFieldConfigValue(parentKey, sub, raw, collapsedOf)
  if (value === undefined) return false
  if (sub.type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (Array.isArray(value)) return value.length > 0
  return true
}

export function structuredListFilled(
  field: ConfigField,
  entries: readonly StructuredListEntryDraft[],
  collapsedOf?: (key: string) => { value: string } | null,
) {
  if (entries.length === 0) return false
  const required = (field.fields ?? []).filter((sub) => sub.required)
  return entries.every((entry) =>
    required.every((sub) => subFieldFilled(field.key, sub, entry[sub.key], collapsedOf)),
  )
}

export function structuredListSummary(saved: unknown): string | null {
  if (!Array.isArray(saved) || saved.length === 0) return null
  return `${saved.length} configured`
}
