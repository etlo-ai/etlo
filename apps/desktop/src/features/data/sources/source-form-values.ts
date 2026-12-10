import { fieldShown } from '@etlo/connector-sdk/shown-fields'
import { booleanValue } from '~/features/connectors/boolean-setting'
import * as choices from '~/features/connectors/choice-setting'
import { ALL, emptyOptions, isAll, pickedValue, settingDone } from '~/features/connectors/field-options'
import {
  doneSteps,
  pageDone,
  setupPages,
  type ConfigField,
  type SetupPage,
} from '~/features/connectors/setup-progress'
import {
  activeStructuredListKeys,
  structuredListConfigValue,
  structuredListFilled,
} from '~/features/connectors/structured-list-setting'
import type { FieldOptions } from '~/features/connectors/use-field-options'
import type { ConnectionTest, DraftInput } from '~/lib/engine'
import { parseList } from '~/lib/list-setting'
import { liveStreamsReadyForSubmit, type StreamsLoad } from '../database/stream-selection'
import type { ChosenForm, ReplicationNames, SourceConfig, SourceFormState } from './source-form-reducer'

type OptionsRead = Pick<FieldOptions, 'collapsed' | 'picker' | 'unusable'>
type WithFormId = Pick<SourceFormState, 'formId'>

const settingOf = (form: ChosenForm) => (key: string) => form.settings[key] ?? ''

const choiceAt = (form: ChosenForm, field: ConfigField) =>
  choices.newSourceChoice(field, settingOf(form))?.value ?? ''

export const offeredChoices = (form: ChosenForm, field: ConfigField) =>
  choices.offeredChoices(field, settingOf(form))

export const chosenOption = (form: ChosenForm, field: ConfigField) =>
  choices.newSourceChoice(field, settingOf(form))

function shownFields(form: ChosenForm) {
  const { configFields } = form.connector
  return configFields.filter(fieldShown(configFields, (field) => choiceAt(form, field)))
}

export const formPages = (form: ChosenForm) => setupPages(form.connector.setup, shownFields(form))

export const lastPage = (form: ChosenForm) => form.page === formPages(form).length - 1

function typedValue(form: ChosenForm, field: ConfigField) {
  if (field.type === 'tables') return form.tables
  if (field.type === 'cursors') return form.cursors
  if (field.type === 'snapshot-days') return form.snapshotDays
  if (field.type === 'boolean') return booleanValue(field, form.settings[field.key])
  if (field.type === 'choice') return choiceAt(form, field)
  const value = form.settings[field.key] ?? ''
  return field.type === 'list' ? parseList(value) : value
}

const PICKED_IN_THE_TABLES: readonly ConfigField['type'][] = ['tables', 'cursors', 'snapshot-days']

const pickedInTheTables = (field: ConfigField) => PICKED_IN_THE_TABLES.includes(field.type)

export const selectionAt = (form: ChosenForm, key: string) => form.selections[key] ?? ALL

export const settingAt = (form: ChosenForm, key: string) => form.settings[key] ?? ''

export const structuredListAt = (form: ChosenForm, key: string) => form.structuredLists[key] ?? []

export const activeStructuredLists = (form: ChosenForm) => activeStructuredListKeys(form.structuredLists)

export function typedSettings(form: ChosenForm): SourceConfig {
  return Object.fromEntries(
    shownFields(form)
      .filter((field) => !field.options && field.type !== 'structured_list' && !pickedInTheTables(field))
      .map((field) => [field.key, typedValue(form, field)]),
  )
}

function pickerValue(form: ChosenForm, field: ConfigField, options: OptionsRead) {
  const held = { selection: form.selections[field.key], typed: form.settings[field.key] }
  return pickedValue(field, { ...held, collapsed: options.collapsed(field.key) })
}

export function sourceConfig(form: ChosenForm, options: OptionsRead): SourceConfig {
  return Object.fromEntries(
    shownFields(form).map((field) => [
      field.key,
      field.type === 'structured_list'
        ? structuredListConfigValue(field, structuredListAt(form, field.key), options.collapsed)
        : field.options
          ? pickerValue(form, field, options)
          : typedValue(form, field),
    ]),
  )
}

const ALWAYS_FILLED: ReadonlySet<ConfigField['type']> = new Set([
  'boolean',
  'choice',
  'cursors',
  'snapshot-days',
])

function pickerFilled(form: ChosenForm, field: ConfigField, options: OptionsRead) {
  const value = pickerValue(form, field, options)
  if (Array.isArray(value)) return value.length > 0
  if (isAll(value)) return !emptyOptions(options.picker(field.key).load)
  return value !== ''
}

export function settingFilled(form: ChosenForm, options: OptionsRead, key: string) {
  const field = form.connector.configFields.find((f) => f.key === key)
  if (!field) return settingAt(form, key).trim() !== ''
  if (ALWAYS_FILLED.has(field.type)) return true
  if (field.type === 'tables') return form.tables.length > 0
  if (field.type === 'structured_list') {
    return structuredListFilled(field, structuredListAt(form, key), options.collapsed)
  }
  if (field.options) return pickerFilled(form, field, options)
  return settingAt(form, key).trim() !== ''
}

const settingsDone = (form: ChosenForm, options: OptionsRead) =>
  settingDone((key) => settingFilled(form, options, key), options.unusable)

export function replicationWanted(form: ChosenForm) {
  const { sourceRead } = form.connector
  if (!sourceRead) return false
  const field = shownFields(form).find((shown) => shown.key === sourceRead.key)
  return field !== undefined && typedValue(form, field) === sourceRead.value
}

export function approvedNames(form: ChosenForm) {
  return replicationWanted(form) && form.statements.status === 'approved' ? form.statements.names : null
}

export function replicationDraft(form: ChosenForm): { replicationNames?: ReplicationNames } {
  const approved = approvedNames(form)
  return approved ? { replicationNames: approved } : {}
}

export function testDraft(form: ChosenForm, options: OptionsRead, typedHosts: string[]): DraftInput {
  return {
    connector: form.connector.id,
    config: sourceConfig(form, options),
    confirmedHosts: [...new Set([...form.confirmedHosts, ...typedHosts])],
    acceptedHostKeys: form.acceptedHostKeys,
    ...replicationDraft(form),
  }
}

interface TypedReach {
  hosts: string[]
  reading: boolean
}

export const testReady = (reach: TypedReach) => reach.hosts.length > 0 && !reach.reading

export const statementsReady = (form: ChosenForm, reach: TypedReach) =>
  testReady(reach) && form.tables.length > 0

export const connectionFieldsOf = (page: SetupPage) => page.fields.filter((field) => field.type !== 'tables')

export const pickedFieldsOf = (page: SetupPage) => page.fields.filter((field) => field.type === 'tables')

export function pageReady(form: ChosenForm, options: OptionsRead, streamsLoad?: StreamsLoad | null) {
  const page = formPages(form)[form.page]
  if (lastPage(form) && replicationWanted(form) && approvedNames(form) === null) return false
  if (
    lastPage(form) &&
    form.connector.hasStreamTemplates &&
    !liveStreamsReadyForSubmit(streamsLoad, form.streamPicks)
  ) {
    return false
  }
  return page !== undefined && pageDone(page, settingsDone(form, options))
}

export const stepsDone = (form: ChosenForm, options: OptionsRead) =>
  doneSteps(form.connector.setup?.steps ?? [], settingsDone(form, options))

export interface TestCall {
  formId: number
  input: DraftInput
}

interface TestRead {
  isPending: boolean
  error: Error | null
  data: ConnectionTest | undefined
  variables: TestCall | undefined
}

export type ConnectionTestShown =
  | { status: 'untested' }
  | { status: 'testing' }
  | { status: 'tested'; test: ConnectionTest }
  | { status: 'failed'; message: string }

function sameInput(a: DraftInput, b: DraftInput) {
  const { acceptedHostKeys: _a, ...settingsA } = a
  const { acceptedHostKeys: _b, ...settingsB } = b
  return JSON.stringify(settingsA) === JSON.stringify(settingsB)
}

export function connectionTestShown(
  state: WithFormId,
  call: TestRead,
  input: DraftInput,
): ConnectionTestShown {
  const { variables } = call
  if (!variables || variables.formId !== state.formId || !sameInput(variables.input, input)) {
    return { status: 'untested' }
  }
  if (call.isPending) return { status: 'testing' }
  if (call.error) return { status: 'failed', message: call.error.message }
  return call.data ? { status: 'tested', test: call.data } : { status: 'untested' }
}
