import type { FieldOptionsOutcome } from '~/lib/engine'
import type { ConfigField, Setup } from './setup-progress'

export const ALL = { all: true } as const

export const isAll = (value: unknown) =>
  typeof value === 'object' && value !== null && (value as { all?: unknown }).all === true

export type Selection = typeof ALL | string[]

export type OptionsLoad = FieldOptionsOutcome | { status: 'unconfirmed'; hosts: string[] }

export const emptyOptions = (load: OptionsLoad | undefined) =>
  load?.status === 'loaded' && load.complete && load.options.length === 0

type FailedRead = Extract<FieldOptionsOutcome, { status: 'refused' | 'failed' }>

export interface Problem {
  message: string
  detail?: string
}

export function problemOf(read: FailedRead): Problem {
  if (read.status === 'failed') return { message: read.message }
  const message = `The API refused this credential (${read.httpStatus}). Check it and its permissions.`
  return { message, detail: read.message }
}

export const settingDone =
  (filled: (key: string) => boolean, unusable: ReadonlySet<string>) => (key: string) =>
    filled(key) && !unusable.has(key)

function positionOf(setup: Setup | null | undefined, key: string) {
  const steps = setup?.steps ?? []
  const index = steps.findIndex((step) => step.fields?.includes(key))
  return index === -1 ? steps.length : index
}

export const displayOrder = (setup: Setup | null | undefined, fields: ConfigField[]) =>
  fields.toSorted((a, b) => positionOf(setup, a.key) - positionOf(setup, b.key))

export interface OptionPickerSpec {
  key: string
  owner: ConfigField
  field: Pick<ConfigField, 'key' | 'type'>
}

export function optionPickers(fields: ConfigField[]): OptionPickerSpec[] {
  const pickers: OptionPickerSpec[] = []
  for (const field of fields) {
    if (field.options) pickers.push({ key: field.key, owner: field, field })
    if (field.type !== 'structured_list') continue
    for (const sub of field.fields ?? []) {
      if (sub.options) pickers.push({ key: `${field.key}.${sub.key}`, owner: field, field: sub })
    }
  }
  return pickers
}

function needed(
  setup: Setup | null | undefined,
  fields: ConfigField[],
  before: ConfigField,
  picker: ConfigField,
) {
  if (!before.required || before.options || before.type === 'structured_list') return false
  if (before.type === 'secret') return true
  const at = positionOf(setup, before.key)
  const pickerAt = positionOf(setup, picker.key)
  if (at !== pickerAt) return at < pickerAt
  const outside = at === (setup?.steps.length ?? 0)
  return outside && fields.indexOf(before) < fields.indexOf(picker)
}

export function lockedPickers(
  setup: Setup | null | undefined,
  fields: ConfigField[],
  filled: (key: string) => boolean,
) {
  const locked = new Set<string>()
  for (const picker of optionPickers(fields)) {
    const waiting = fields.some((field) => needed(setup, fields, field, picker.owner) && !filled(field.key))
    if (waiting) locked.add(picker.key)
  }
  return locked
}

export function credentialField(setup: Setup | null | undefined, fields: ConfigField[], picker: string) {
  const ownerKey = picker.split('.')[0] ?? picker
  const ordered = displayOrder(setup, fields)
  const index = ordered.findIndex((field) => field.key === ownerKey)
  const above = ordered.slice(0, Math.max(index, 0))
  return above.findLast((field) => field.type === 'secret')?.key
}

export const accountLocked = (fields: ConfigField[], filled: (key: string) => boolean) =>
  fields.some(
    (field) => field.required && !field.options && field.type !== 'structured_list' && !filled(field.key),
  )

export const accountField = (setup: Setup | null | undefined, fields: ConfigField[]) =>
  displayOrder(setup, fields).findLast((field) => field.type === 'secret')?.key

export interface PickerInput {
  selection?: Selection
  typed?: string
  collapsed?: { value: string } | null
}

export function pickedValue(field: ConfigField, { selection, typed, collapsed }: PickerInput) {
  if (field.type === 'list') return selection ?? ALL
  return typed || collapsed?.value || ''
}

export function collapsedOption(field: Pick<ConfigField, 'type'>, load: OptionsLoad | undefined) {
  if (field.type !== 'string' || load?.status !== 'loaded') return null
  if (!load.complete || load.options.length !== 1) return null
  return load.options[0] ?? null
}
