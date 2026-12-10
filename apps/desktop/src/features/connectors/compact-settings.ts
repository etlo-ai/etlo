import { databaseMoved } from '@etlo/connector-sdk/database-moved'
import { fieldShown } from '@etlo/connector-sdk/shown-fields'
import type { ReplicationNames, StatementsApproval } from '~/features/data/sources/source-form-reducer'
import type { SourceAccount, SavedSettings } from '~/lib/engine'
import { storedBoolean } from './boolean-setting'
import { chosenChoice, choiceValue, type SettingOf } from './choice-setting'
import { ALL, displayOrder, isAll, type Selection } from './field-options'
import type { ConfigField, Setup, SetupStep } from './setup-progress'
import { structuredListSummary } from './structured-list-setting'

export interface CompactRow {
  field: ConfigField
  summary: string | null
  optional: boolean
  action: 'Replace' | 'Change'
  guide: SetupStep[]
}

export function selectionOf(value: unknown) {
  if (isAll(value)) return ALL
  const chosen = listedValues(value)
    .map((v) => v.trim())
    .filter(Boolean)
  return chosen.length > 0 ? chosen : undefined
}

function listedValues(value: unknown) {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') return value.split(/[\n,]/)
  return []
}

export function settingNow(saved: SavedSettings, edited: Record<string, string>): SettingOf {
  return (key) => edited[key] ?? listText(saved.config[key])
}

const listText = (value: unknown) => (value === undefined || value === null ? '' : String(value))

function summaryOf(field: ConfigField, saved: SavedSettings) {
  if (field.type === 'secret') return saved.credentials[field.key] ? 'Saved' : null
  if (field.type === 'choice') return chosenChoice(field, settingNow(saved, {}))?.label ?? null
  const value = saved.config[field.key]
  if (field.type === 'structured_list') return structuredListSummary(value)
  if (field.type === 'list') {
    const selection = selectionOf(value)
    if (selection === undefined) return null
    if (!Array.isArray(selection)) return `All ${field.label.toLowerCase()}`
    return field.options ? `${selection.length} selected` : selection.join(', ')
  }
  if (value === undefined || value === null || value === '') return null
  if (field.type === 'boolean') return storedBoolean(value) ? 'Yes' : 'No'
  return String(value)
}

function guideOf(setup: Setup | null | undefined, key: string) {
  const steps = setup?.steps ?? []
  const at = steps.findIndex((step) => step.fields?.includes(key))
  if (at === -1) return []
  const earlier = steps.slice(0, at)
  const start = earlier.findLastIndex((step) => (step.fields ?? []).length > 0) + 1
  return steps.slice(start, at + 1)
}

const shownNow = (fields: ConfigField[], settingOf: SettingOf) =>
  fieldShown(fields, (field) => choiceValue(field, settingOf))

export const compactRows = (
  setup: Setup | null | undefined,
  fields: ConfigField[],
  saved: SavedSettings,
  edited: Record<string, string>,
) =>
  displayOrder(setup, fields)
    .filter((field) => !['tables', 'cursors', 'snapshot-days'].includes(field.type))
    .filter(shownNow(fields, settingNow(saved, edited)))
    .map((field): CompactRow => ({
      field,
      summary: summaryOf(field, saved),
      optional: !field.required && field.type !== 'choice',
      action: field.type === 'secret' ? 'Replace' : 'Change',
      guide: field.type === 'secret' ? guideOf(setup, field.key) : [],
    }))

export const rowsOpenAtStart = (rows: CompactRow[]) =>
  new Set(rows.filter((row) => row.summary === null).map((row) => row.field.key))

export function removedItems(saved: unknown, next: Selection, options: string[]) {
  if (!Array.isArray(next)) return []
  const before = selectionOf(saved)
  if (before === undefined) return []
  const synced = Array.isArray(before) ? before : options
  return synced.filter((value) => !next.includes(value))
}

export function narrowingNotice(field: ConfigField, removed: string[]) {
  if (removed.length === 0) return null
  const what = removed.length === 1 ? removed[0] : `${removed.length} removed ${field.label.toLowerCase()}`
  return `Rows from ${what} will be marked deleted at the next sync.`
}

export function accountLine(saved: SourceAccount | undefined, replaced: SourceAccount | undefined) {
  if (saved && replaced && replaced.id !== saved.id) {
    return {
      different: `This token belongs to ${replaced.label}, not ${saved.label}; add a new source for that account.`,
    }
  }
  const shown = replaced ?? saved
  return shown ? { connected: shown.label } : null
}

export type ReplicationChange = 'none' | 'turned on' | 'turned off' | 'moved'

interface SourceReadOf {
  key: string
  value: string | number | boolean
  databaseBy: string[]
}

export function replicationChange(
  sourceRead: SourceReadOf | null,
  saved: Record<string, unknown>,
  changes: Record<string, unknown>,
): ReplicationChange {
  if (!sourceRead) return 'none'
  const before = saved[sourceRead.key] === sourceRead.value
  const after = { ...saved, ...changes }[sourceRead.key] === sourceRead.value
  if (before !== after) return after ? 'turned on' : 'turned off'
  return after && databaseMoved(sourceRead.databaseBy, saved, changes) ? 'moved' : 'none'
}

export type ApprovalSent = { status: 'none' } | { status: 'approved'; names: ReplicationNames }

export const NO_APPROVAL: ApprovalSent = { status: 'none' }

export type ReplicationSave = { status: 'waits for approval' } | { status: 'ready'; approval: ApprovalSent }

export function replicationSave(change: ReplicationChange, approval: StatementsApproval): ReplicationSave {
  if (change !== 'turned on' && change !== 'moved') return { status: 'ready', approval: NO_APPROVAL }
  if (approval.status !== 'approved') return { status: 'waits for approval' }
  return { status: 'ready', approval }
}

export const choiceShown = (
  field: ConfigField,
  saved: SavedSettings,
  edited: Record<string, string>,
  open: ReadonlySet<string>,
) => chosenChoice(field, settingNow(saved, open.has(field.key) ? edited : {}))
