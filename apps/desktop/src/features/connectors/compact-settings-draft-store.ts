import { listText, parseList } from '~/lib/list-setting'
import { createStore } from '~/lib/store'
import { booleanValue } from './boolean-setting'
import { choiceValue, type SettingOf } from './choice-setting'
import { selectionOf, type CompactRow } from './compact-settings'
import { ALL, type Selection } from './field-options'
import type { ConfigField } from './setup-progress'
import {
  addStructuredEntry,
  draftEntriesFromSaved,
  removeStructuredEntry,
  structuredListConfigValue,
  updateStructuredEntry,
  type StructuredListDraftValue,
  type StructuredListEntryDraft,
} from './structured-list-setting'

export interface CompactSettingsDraftState {
  values: Record<string, string>
  open: Set<string>
  selections: Record<string, Selection>
  structuredLists: Record<string, StructuredListEntryDraft[]>
  confirmedHosts: string[]
}

function applyOpenedField(
  field: ConfigField,
  savedValue: unknown,
  open: Set<string>,
  values: Record<string, string>,
  selections: Record<string, Selection>,
  structuredLists: Record<string, StructuredListEntryDraft[]>,
) {
  open.add(field.key)
  if (field.type === 'structured_list') {
    structuredLists[field.key] = draftEntriesFromSaved(field, savedValue)
  } else if (field.type === 'list' && field.options) {
    selections[field.key] = selectionOf(savedValue) ?? ALL
  } else if (field.type !== 'secret') {
    values[field.key] = listText(savedValue)
  }
}

function withoutKeys<Value>(record: Record<string, Value>, keys: ReadonlySet<string>): Record<string, Value> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.has(key)))
}

export function createCompactSettingsDraft(initialOpen: ReadonlySet<string>) {
  return createStore<
    CompactSettingsDraftState,
    {
      openRow: (field: ConfigField, savedValue: unknown) => void
      openRows: (fields: readonly ConfigField[], savedConfig: Record<string, unknown>) => void
      closeRow: (key: string) => void
      closeRows: (keys: readonly string[]) => void
      setValue: (key: string, value: string) => void
      setSelection: (key: string, value: Selection) => void
      addStructuredItem: (field: ConfigField) => void
      removeStructuredItem: (key: string, index: number) => void
      setStructuredValue: (
        key: string,
        index: number,
        subKey: string,
        value: StructuredListDraftValue,
      ) => void
      confirmHosts: (hosts: readonly string[]) => void
      clearAfterSave: () => void
    }
  >(
    {
      values: {},
      open: new Set(initialOpen),
      selections: {},
      structuredLists: {},
      confirmedHosts: [],
    },
    (read, publish) => ({
      openRow: (field, savedValue) => {
        const current = read()
        const open = new Set(current.open)
        const values = { ...current.values }
        const selections = { ...current.selections }
        const structuredLists = { ...current.structuredLists }
        applyOpenedField(field, savedValue, open, values, selections, structuredLists)
        publish({ ...current, open, values, selections, structuredLists })
      },
      openRows: (fields, savedConfig) => {
        if (fields.length === 0) return
        const current = read()
        const open = new Set(current.open)
        const values = { ...current.values }
        const selections = { ...current.selections }
        const structuredLists = { ...current.structuredLists }
        for (const field of fields) {
          applyOpenedField(field, savedConfig[field.key], open, values, selections, structuredLists)
        }
        publish({ ...current, open, values, selections, structuredLists })
      },
      closeRow: (key) => {
        const current = read()
        const keys = new Set([key])
        const open = new Set([...current.open].filter((existing) => existing !== key))
        publish({
          ...current,
          open,
          values: withoutKeys(current.values, keys),
          selections: withoutKeys(current.selections, keys),
          structuredLists: withoutKeys(current.structuredLists, keys),
        })
      },
      closeRows: (keys) => {
        if (keys.length === 0) return
        const current = read()
        const removed = new Set(keys)
        const open = new Set([...current.open].filter((existing) => !removed.has(existing)))
        publish({
          ...current,
          open,
          values: withoutKeys(current.values, removed),
          selections: withoutKeys(current.selections, removed),
          structuredLists: withoutKeys(current.structuredLists, removed),
        })
      },
      setValue: (key, value) => {
        const current = read()
        if (current.values[key] === value) return
        publish({ ...current, values: { ...current.values, [key]: value } })
      },
      setSelection: (key, value) => {
        const current = read()
        publish({ ...current, selections: { ...current.selections, [key]: value } })
      },
      addStructuredItem: (field) => {
        const current = read()
        publish({ ...current, structuredLists: addStructuredEntry(current.structuredLists, field) })
      },
      removeStructuredItem: (key, index) => {
        const current = read()
        publish({ ...current, structuredLists: removeStructuredEntry(current.structuredLists, key, index) })
      },
      setStructuredValue: (key, index, subKey, value) => {
        const current = read()
        const structuredLists = updateStructuredEntry(current.structuredLists, key, index, subKey, value)
        if (!structuredLists) return
        publish({ ...current, structuredLists })
      },
      confirmHosts: (hosts) => {
        const current = read()
        const merged = [...new Set([...current.confirmedHosts, ...hosts])]
        if (merged.length === current.confirmedHosts.length) return
        publish({ ...current, confirmedHosts: merged })
      },
      clearAfterSave: () => {
        const current = read()
        if (
          current.open.size === 0 &&
          Object.keys(current.values).length === 0 &&
          Object.keys(current.selections).length === 0 &&
          Object.keys(current.structuredLists).length === 0
        ) {
          return
        }
        publish({ ...current, open: new Set(), values: {}, selections: {}, structuredLists: {} })
      },
    }),
  )
}

function textFieldChange(field: ConfigField, text: string | undefined): unknown {
  if (text === undefined || (field.type === 'secret' && text === '')) return undefined
  if (field.type === 'boolean') return booleanValue(field, text)
  if (field.type === 'list') return parseList(text)
  return field.type === 'number' && text !== '' ? Number(text) : text
}

export function fieldChange(
  field: ConfigField,
  draft: Pick<CompactSettingsDraftState, 'open' | 'values' | 'selections' | 'structuredLists'>,
  current: SettingOf,
  collapsedOf?: (key: string) => { value: string } | null,
): unknown {
  if (!draft.open.has(field.key)) return undefined
  if (field.type === 'structured_list') {
    const entries = draft.structuredLists[field.key]
    return entries === undefined ? undefined : structuredListConfigValue(field, entries, collapsedOf)
  }
  if (field.type === 'list' && field.options) return draft.selections[field.key]
  if (field.type === 'choice') return choiceValue(field, current)
  return textFieldChange(field, draft.values[field.key])
}

export function editedChanges(
  rows: readonly CompactRow[],
  draft: Pick<CompactSettingsDraftState, 'open' | 'values' | 'selections' | 'structuredLists'>,
  current: SettingOf,
  collapsedOf?: (key: string) => { value: string } | null,
): Record<string, unknown> {
  return Object.fromEntries(
    rows.flatMap(({ field }) => {
      const value = fieldChange(field, draft, current, collapsedOf)
      return value === undefined ? [] : [[field.key, value]]
    }),
  )
}

export function draftWithoutOptions(
  fields: readonly ConfigField[],
  changes: Record<string, unknown>,
): Record<string, unknown> {
  const excluded = new Set(
    fields.filter((field) => field.options || field.type === 'structured_list').map((field) => field.key),
  )
  return Object.fromEntries(Object.entries(changes).filter(([key]) => !excluded.has(key)))
}
