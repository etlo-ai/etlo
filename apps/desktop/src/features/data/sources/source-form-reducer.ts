import { TLS_KEY, tlsOfSslmode } from '@etlo/connector-sdk/tls-settings'
import { parseConnectionString } from '@etlo/connector-sdk/connection-string'
import type { SnapshotDays } from '@etlo/connector-sdk/snapshot-days'
import type { Selection } from '~/features/connectors/field-options'
import type { ConfigField } from '~/features/connectors/setup-progress'
import {
  addStructuredEntry,
  emptyStructuredEntry,
  removeStructuredEntry,
  updateStructuredEntry,
  type StructuredListDraftValue,
  type StructuredListEntryDraft,
} from '~/features/connectors/structured-list-setting'
import { notSavedLine, typedHostsOf } from '~/features/connectors/typed-hosts'
import type { Exec } from '~/lib/effect-store'
import { EngineError, type FormConnector, type NewSourceInput, type SourceReach } from '~/lib/engine'
import { streamSettingsFromPicks, toggledStream, type StreamPicks } from '../database/stream-selection'
import {
  cursorPicked,
  pickedCursors,
  pickedSnapshotDays,
  snapshotDaysAfterCursor,
  snapshotDaysPicked,
  type Cursors,
  type SnapshotDaysByTable,
} from '../tables/table-picker'
import { approvalsOf, asksApproval } from '../database/website-reach'
import { approvedNames, lastPage } from './source-form-values'

export {
  activeStructuredLists,
  chosenOption,
  connectionFieldsOf,
  connectionTestShown,
  formPages,
  lastPage,
  offeredChoices,
  pageReady,
  pickedFieldsOf,
  replicationDraft,
  replicationWanted,
  selectionAt,
  settingAt,
  settingFilled,
  sourceConfig,
  statementsReady,
  stepsDone,
  structuredListAt,
  testDraft,
  testReady,
  typedSettings,
  type ConnectionTestShown,
  type TestCall,
} from './source-form-values'

const DEFAULT_SCHEDULE = '60'

export type SourceConfig = Record<string, unknown>

type HostKeys = Record<string, string>

export type ReplicationNames = NonNullable<NewSourceInput['approvedReplication']>

export type StatementsApproval = { status: 'not-approved' } | { status: 'approved'; names: ReplicationNames }

export type StatementsShown = 'for these settings' | 'for settings since edited'

export type PasteState =
  | { status: 'none' }
  | { status: 'filled'; ignored: string[] }
  | { status: 'refused'; message: string }

export interface ChosenForm {
  connector: FormConnector
  page: number
  name: string
  schedule: string
  settings: Record<string, string>
  paste: PasteState
  selections: Record<string, Selection>
  structuredLists: Record<string, StructuredListEntryDraft[]>
  confirmedHosts: string[]
  acceptedHostKeys: HostKeys
  confirming: SourceReach | null
  streamPicks: StreamPicks
  visibleStreams: readonly string[] | null
  tables: readonly string[]
  cursors: Cursors
  statements: StatementsApproval
  snapshotDays: SnapshotDaysByTable
}

export interface SourceFormState {
  open: boolean
  form: ChosenForm | null
  formId: number
  revision: number
}

export interface HostsCall {
  formId: number
  connector: string
  config: SourceConfig
}

export interface SaveCall {
  formId: number
  connector: string
  input: NewSourceInput
}

type FormEvent =
  | { type: 'setting-changed'; key: string; value: string }
  | { type: 'connection-string-pasted'; text: string }
  | { type: 'option-picked'; key: string; selection: Selection }
  | { type: 'structured-item-added'; field: ConfigField }
  | { type: 'structured-item-removed'; key: string; index: number }
  | {
      type: 'structured-value-changed'
      key: string
      index: number
      subKey: string
      value: StructuredListDraftValue
    }
  | { type: 'picker-hosts-confirmed'; hosts: string[] }
  | { type: 'connection-tested'; hosts: string[]; passed: boolean; acceptedHostKeys: HostKeys }
  | { type: 'page-chosen'; page: number }
  | { type: 'name-typed'; name: string }
  | { type: 'schedule-picked'; schedule: string }
  | { type: 'stream-toggled'; name: string; checked: boolean; defaultSelected: boolean }
  | { type: 'tables-picked'; tables: readonly string[] }
  | { type: 'cursor-picked'; table: string; cursor: string | null }
  | { type: 'statements-approved'; names: ReplicationNames }
  | { type: 'statements-withdrawn' }
  | { type: 'snapshot-days-picked'; table: string; days: SnapshotDays }
  | { type: 'submitted'; config: SourceConfig; visibleStreams?: readonly string[] }
  | { type: 'hosts-checked'; revision: number; config: SourceConfig; reach: SourceReach }
  | { type: 'hosts-check-failed'; revision: number; error: Error }

export type SourceFormEvent =
  | FormEvent
  | { type: 'dialog-opened'; connector: FormConnector | null }
  | { type: 'closed' }
  | { type: 'connector-picked'; connector: FormConnector }
  | { type: 'back-pressed' }
  | { type: 'source-added' }

export interface FormToast {
  title: string
  description?: string
  kind: 'success' | 'error'
}

export type SourceFormEffect =
  | { type: 'check-hosts'; revision: number; call: HostsCall }
  | { type: 'add-source'; call: SaveCall }
  | { type: 'show-toast'; toast: FormToast }

export const initialSourceForm: SourceFormState = { open: false, form: null, formId: 0, revision: 0 }

function initialStructuredLists(connector: FormConnector): Record<string, StructuredListEntryDraft[]> {
  return Object.fromEntries(
    connector.configFields
      .filter((field) => field.type === 'structured_list' && field.required)
      .map((field) => [field.key, [emptyStructuredEntry(field)]]),
  )
}

function freshForm(connector: FormConnector): ChosenForm {
  return {
    connector,
    page: 0,
    name: '',
    schedule: DEFAULT_SCHEDULE,
    settings: {},
    paste: { status: 'none' },
    selections: {},
    structuredLists: initialStructuredLists(connector),
    confirmedHosts: [],
    acceptedHostKeys: {},
    confirming: null,
    streamPicks: {},
    visibleStreams: null,
    tables: [],
    cursors: {},
    statements: { status: 'not-approved' },
    snapshotDays: {},
  }
}

function isRoleRefusal(error: Error | null): error is EngineError {
  return error instanceof EngineError && error.status === 403
}

const refusedToast = (error: Error): FormToast => ({
  title: "Can't add the source",
  description: error.message,
  kind: 'error',
})

export type SaveOutcome = { saved: NewSourceInput } | { failed: Error }

export function saveToast(outcome: SaveOutcome): FormToast | null {
  if ('saved' in outcome) {
    return { title: `Added ${outcome.saved.name}. First sync started.`, kind: 'success' }
  }
  return isRoleRefusal(outcome.failed) ? refusedToast(outcome.failed) : null
}

function sourceInput(form: ChosenForm, config: SourceConfig, reach: SourceReach): NewSourceInput {
  const approved = approvedNames(form)
  const visible = form.visibleStreams ? new Set(form.visibleStreams) : undefined
  return {
    ...(approved ? { approvedReplication: approved } : {}),
    name: form.name || form.connector.name,
    config,
    scheduleMinutes: Number(form.schedule) || undefined,
    streams: streamSettingsFromPicks(form.streamPicks, visible),
    confirmedHosts: typedHostsOf(reach),
    ...(Object.keys(form.acceptedHostKeys).length > 0 ? { acceptedHostKeys: form.acceptedHostKeys } : {}),
    ...approvalsOf(reach),
  }
}

const movedOn = (state: SourceFormState, change: Partial<SourceFormState>): SourceFormState => ({
  ...state,
  ...change,
  revision: state.revision + 1,
})

const started = (state: SourceFormState, connector: FormConnector | null): Partial<SourceFormState> =>
  connector ? { form: freshForm(connector), formId: state.formId + 1 } : { form: null }

function addSource(state: SourceFormState, form: ChosenForm, config: SourceConfig, reach: SourceReach) {
  const call = { formId: state.formId, connector: form.connector.id, input: sourceInput(form, config, reach) }
  return { type: 'add-source', call } as const
}

function pastedInto(form: ChosenForm, text: string): Partial<ChosenForm> {
  const format = form.connector.connectionString
  if (!format) return {}
  const parsed = parseConnectionString(text, format)
  if (parsed.status === 'refused') return { paste: parsed }
  const declared = new Set(form.connector.configFields.map((field) => field.key))
  const filled = Object.entries(parsed.fields).filter(([key]) => declared.has(key))
  const host = parsed.fields.host ?? form.settings.host ?? ''
  const tls = tlsOfSslmode(parsed.sslmode, host)
  const tlsFilled = declared.has(TLS_KEY) && tls !== 'unset' ? [[TLS_KEY, tls]] : []
  return {
    settings: { ...form.settings, ...Object.fromEntries([...filled, ...tlsFilled]) },
    paste: { status: 'filled', ignored: parsed.ignored },
  }
}

function testedConnection(
  form: ChosenForm,
  event: Extract<FormEvent, { type: 'connection-tested' }>,
): Partial<ChosenForm> {
  const acceptedHostKeys = { ...form.acceptedHostKeys, ...event.acceptedHostKeys }
  if (!event.passed) return { acceptedHostKeys }
  return { acceptedHostKeys, confirmedHosts: [...new Set([...form.confirmedHosts, ...event.hosts])] }
}

function submitForm(
  state: SourceFormState,
  form: ChosenForm,
  config: SourceConfig,
  visibleStreams: readonly string[] | undefined,
  exec: Exec<SourceFormEffect>,
): SourceFormState {
  if (!lastPage(form)) {
    return movedOn({ ...state, form: { ...form, page: form.page + 1, confirming: null } }, {})
  }
  const nextForm: ChosenForm = { ...form, visibleStreams: visibleStreams ?? null }
  const nextState: SourceFormState = { ...state, form: nextForm }
  if (nextForm.confirming) {
    exec(addSource(nextState, nextForm, config, nextForm.confirming))
    return nextState
  }
  exec({
    type: 'check-hosts',
    revision: nextState.revision,
    call: { formId: nextState.formId, connector: nextForm.connector.id, config },
  })
  return nextState
}

function formReducer(
  state: SourceFormState,
  form: ChosenForm,
  event: FormEvent,
  exec: Exec<SourceFormEffect>,
): SourceFormState {
  const changed = (change: Partial<ChosenForm>) => ({ ...state, form: { ...form, ...change } })
  const moved = (change: Partial<ChosenForm>) => movedOn(changed(change), {})
  switch (event.type) {
    case 'setting-changed':
      return moved({ settings: { ...form.settings, [event.key]: event.value }, confirming: null })
    case 'connection-string-pasted':
      return moved({ ...pastedInto(form, event.text), confirming: null })
    case 'option-picked':
      return moved({ selections: { ...form.selections, [event.key]: event.selection } })
    case 'structured-item-added':
      return moved({ structuredLists: addStructuredEntry(form.structuredLists, event.field) })
    case 'structured-item-removed':
      return moved({ structuredLists: removeStructuredEntry(form.structuredLists, event.key, event.index) })
    case 'structured-value-changed': {
      const updated = updateStructuredEntry(
        form.structuredLists,
        event.key,
        event.index,
        event.subKey,
        event.value,
      )
      return updated ? moved({ structuredLists: updated }) : state
    }
    case 'picker-hosts-confirmed':
      return changed({ confirmedHosts: [...new Set([...form.confirmedHosts, ...event.hosts])] })
    case 'connection-tested':
      return changed(testedConnection(form, event))
    case 'page-chosen':
      return moved({ page: event.page, confirming: null })
    case 'name-typed':
      return changed({ name: event.name })
    case 'schedule-picked':
      return changed({ schedule: event.schedule })
    case 'stream-toggled':
      return changed({
        streamPicks: toggledStream(form.streamPicks, event.name, event.checked, event.defaultSelected),
      })
    case 'tables-picked':
      return changed({
        tables: event.tables,
        cursors: pickedCursors(form.cursors, event.tables),
        snapshotDays: pickedSnapshotDays(form.snapshotDays, event.tables),
      })
    case 'cursor-picked':
      return changed({
        cursors: cursorPicked(form.cursors, event.table, event.cursor),
        snapshotDays: snapshotDaysAfterCursor(form.snapshotDays, event.table, event.cursor),
      })
    case 'snapshot-days-picked':
      return changed({ snapshotDays: snapshotDaysPicked(form.snapshotDays, event.table, event.days) })
    case 'statements-approved':
      return moved({ statements: { status: 'approved', names: event.names }, confirming: null })
    case 'statements-withdrawn':
      return moved({ statements: { status: 'not-approved' }, confirming: null })
    case 'submitted':
      return submitForm(state, form, event.config, event.visibleStreams, exec)
    case 'hosts-checked':
      if (event.revision !== state.revision) return state
      if (asksApproval(event.reach)) return changed({ confirming: event.reach })
      exec(addSource(state, form, event.config, event.reach))
      return state
    case 'hosts-check-failed':
      if (event.revision === state.revision && isRoleRefusal(event.error)) {
        exec({ type: 'show-toast', toast: refusedToast(event.error) })
      }
      return state
  }
}

export function sourceFormReducer(
  state: SourceFormState,
  event: SourceFormEvent,
  exec: Exec<SourceFormEffect>,
): SourceFormState {
  switch (event.type) {
    case 'dialog-opened':
      return movedOn(state, { open: true, ...started(state, event.connector) })
    case 'connector-picked':
      return movedOn(state, started(state, event.connector))
    case 'back-pressed':
      return movedOn(state, { form: null })
    case 'closed':
    case 'source-added':
      return movedOn(state, { open: false })
    case 'setting-changed':
    case 'connection-string-pasted':
    case 'option-picked':
    case 'structured-item-added':
    case 'structured-item-removed':
    case 'structured-value-changed':
    case 'picker-hosts-confirmed':
    case 'connection-tested':
    case 'page-chosen':
    case 'name-typed':
    case 'schedule-picked':
    case 'stream-toggled':
    case 'tables-picked':
    case 'cursor-picked':
    case 'statements-approved':
    case 'statements-withdrawn':
    case 'snapshot-days-picked':
    case 'submitted':
    case 'hosts-checked':
    case 'hosts-check-failed':
      return state.form ? formReducer(state, state.form, event, exec) : state
  }
}

export const dialogOpen = (state: SourceFormState) => state.open

export const formShown = (state: SourceFormState) => state.form !== null

export interface ShownForm {
  form: ChosenForm
  formId: number
}

export const shownForm = (state: SourceFormState): ShownForm | null =>
  state.form && { form: state.form, formId: state.formId }

export const sameShownForm = (before: ShownForm | null, after: ShownForm | null) =>
  before?.form === after?.form && before?.formId === after?.formId

type WithFormId = Pick<SourceFormState, 'formId'>

const ofThisForm = (state: WithFormId, call: { variables?: { formId: number } }) =>
  call.variables?.formId === state.formId

export const callPending = (
  state: WithFormId,
  call: { isPending: boolean; variables?: { formId: number } },
) => call.isPending && ofThisForm(state, call)

interface CallRead<Variables> {
  error: Error | null
  variables?: Variables
}

export function formError(state: WithFormId, saved: CallRead<SaveCall>, checked: CallRead<HostsCall>) {
  const saveError = ofThisForm(state, saved) ? saved.error : null
  const failed = saveError ?? (ofThisForm(state, checked) ? checked.error : null)
  if (!failed || isRoleRefusal(failed)) return undefined
  if (failed !== saveError) return failed.message
  const addressSent = (saved.variables?.input.confirmedHosts?.length ?? 0) > 0
  return notSavedLine(failed.message, { confirming: addressSent })
}
