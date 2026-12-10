import type { HostKeySeen } from '~/features/data/database/host-key-trust'
import { bastionKeyTestable } from '~/features/data/database/readiness-key'
import type {
  ReplicationNames,
  StatementsApproval,
  StatementsShown,
} from '~/features/data/sources/source-form-reducer'
import type { Exec } from '~/lib/effect-store'
import type { ConnectionTest, ConnectorSummary, DraftInput } from '~/lib/engine'
import { NO_APPROVAL, type ApprovalSent, type ReplicationSave } from './compact-settings'
import { notSavedLine } from './typed-hosts'

type HostKeys = Record<string, string>

export interface SettingsSave {
  changes: Record<string, unknown>
  confirmedHosts: string[]
  approval: ApprovalSent
  acceptedHostKeys: HostKeys
}

type KeyTest = { status: 'none' } | { status: 'after a refusal'; input: DraftInput }

export interface SettingsSaveRequest extends SettingsSave {
  confirming: boolean
  keyTest: KeyTest
}

export interface SettingsSaveCall extends SettingsSaveRequest {
  save: number
}

type KeyCheck =
  | { status: 'none' }
  | { status: 'testing'; call: SettingsSaveCall }
  | { status: 'asked'; call: SettingsSaveCall; hostKey: HostKeySeen }

export interface CompactSettingsState {
  statements: StatementsApproval
  approvalTiedTo: string[]
  readinessKeys: HostKeys
  keyCheck: KeyCheck
  saves: number
}

export type CompactSettingsEvent =
  | { type: 'statements-approved'; names: ReplicationNames; shown: StatementsShown }
  | { type: 'statements-withdrawn' }
  | { type: 'submitted'; request: SettingsSaveRequest }
  | { type: 'save-refused'; call: SettingsSaveCall }
  | { type: 'edited-tested'; call: SettingsSaveCall; test: ConnectionTest }
  | { type: 'edited-test-failed'; call: SettingsSaveCall }
  | { type: 'key-accepted'; host: string; fingerprint: string }
  | { type: 'settings-edited'; key: string }
  | { type: 'readiness-key-accepted'; host: string; fingerprint: string }

export type CompactSettingsEffect =
  | { type: 'save'; call: SettingsSaveCall }
  | { type: 'test-edited'; call: SettingsSaveCall; input: DraftInput }
  | { type: 'reset-save' }

export const compactSettingsFor = (approvalTiedTo: string[]): CompactSettingsState => ({
  statements: { status: 'not-approved' },
  approvalTiedTo,
  readinessKeys: {},
  keyCheck: { status: 'none' },
  saves: 0,
})

const NO_KEY_CHECK: KeyCheck = { status: 'none' }

const NOT_APPROVED: StatementsApproval = { status: 'not-approved' }

function saved(
  state: CompactSettingsState,
  request: SettingsSaveRequest,
  exec: Exec<CompactSettingsEffect>,
): CompactSettingsState {
  const call = { ...request, save: state.saves + 1 }
  exec({ type: 'save', call })
  return { ...state, keyCheck: NO_KEY_CHECK, saves: call.save }
}

function withKeyAccepted(call: SettingsSaveCall, accepted: HostKeys): SettingsSaveRequest {
  const { save: _sent, ...request } = call
  return {
    ...request,
    acceptedHostKeys: accepted,
    keyTest:
      call.keyTest.status === 'none'
        ? call.keyTest
        : { status: 'after a refusal', input: { ...call.keyTest.input, acceptedHostKeys: accepted } },
  }
}

const testingFor = (state: CompactSettingsState, call: SettingsSaveCall) =>
  state.keyCheck.status === 'testing' && state.keyCheck.call.save === call.save

export function compactSettingsReducer(
  state: CompactSettingsState,
  event: CompactSettingsEvent,
  exec: Exec<CompactSettingsEffect>,
): CompactSettingsState {
  switch (event.type) {
    case 'statements-approved':
      if (event.shown === 'for settings since edited') return state
      return { ...state, statements: { status: 'approved', names: event.names } }
    case 'statements-withdrawn':
      return { ...state, statements: NOT_APPROVED }
    case 'submitted':
      return saved(state, event.request, exec)
    case 'save-refused':
      if (event.call.save !== state.saves || event.call.keyTest.status === 'none') return state
      exec({ type: 'test-edited', call: event.call, input: event.call.keyTest.input })
      return { ...state, keyCheck: { status: 'testing', call: event.call } }
    case 'edited-tested':
      if (!testingFor(state, event.call)) return state
      if (event.test.status !== 'key-to-accept') return { ...state, keyCheck: NO_KEY_CHECK }
      return { ...state, keyCheck: { status: 'asked', call: event.call, hostKey: event.test.hostKey } }
    case 'edited-test-failed':
      return testingFor(state, event.call) ? { ...state, keyCheck: NO_KEY_CHECK } : state
    case 'key-accepted':
      if (state.keyCheck.status !== 'asked') return state
      return saved(state, withKeyAccepted(state.keyCheck.call, { [event.host]: event.fingerprint }), exec)
    case 'settings-edited': {
      exec({ type: 'reset-save' })
      const withdrawn = state.approvalTiedTo.includes(event.key)
      return {
        ...state,
        keyCheck: NO_KEY_CHECK,
        statements: withdrawn ? NOT_APPROVED : state.statements,
      }
    }
    case 'readiness-key-accepted':
      return { ...state, readinessKeys: { ...state.readinessKeys, [event.host]: event.fingerprint } }
  }
}

export const readinessKeysOf = (state: CompactSettingsState) => state.readinessKeys

export const statementsOf = (state: CompactSettingsState) => state.statements

export const keyCheckOf = (state: CompactSettingsState) => state.keyCheck

export const keyAsked = (keyCheck: KeyCheck) => (keyCheck.status === 'asked' ? keyCheck.hostKey : null)

interface SaveRead {
  isPending: boolean
  error: Error | null
  variables?: SettingsSaveCall
}

export function sendingCall(keyCheck: KeyCheck, save: Pick<SaveRead, 'isPending' | 'variables'>) {
  if (save.isPending && save.variables) return save.variables
  return keyCheck.status === 'testing' ? keyCheck.call : null
}

export const savePending = (
  sending: SettingsSaveCall | null,
  hostsReading: boolean,
  replication: ReplicationSave,
) => sending !== null || hostsReading || replication.status === 'waits for approval'

export const confirmSending = (call: SettingsSaveCall | null) =>
  call !== null && Object.keys(call.changes).length === 0

export function saveErrorShown(keyCheck: KeyCheck, save: Pick<SaveRead, 'error' | 'variables'>) {
  if (!save.error || !save.variables) return null
  if (keyCheck.status !== 'none' && keyCheck.call.save === save.variables.save) return null
  return notSavedLine(save.error.message, { confirming: save.variables.confirming })
}

interface SaveRequestInput {
  connector: Pick<ConnectorSummary, 'id' | 'hasTest'>
  source: string | undefined
  savedConfig: Record<string, unknown>
  changes: Record<string, unknown>
  confirming: boolean
  confirmedHosts: string[]
  replication: ReplicationSave
  acceptedHostKeys: HostKeys
}

export function saveRequest(input: SaveRequestInput): SettingsSaveRequest {
  const { connector, source, savedConfig, changes, confirmedHosts, acceptedHostKeys } = input
  const tunnelled = bastionKeyTestable(connector, { ...savedConfig, ...changes })
  return {
    changes,
    confirming: input.confirming,
    confirmedHosts,
    approval: input.replication.status === 'ready' ? input.replication.approval : NO_APPROVAL,
    acceptedHostKeys,
    keyTest:
      source !== undefined && tunnelled
        ? {
            status: 'after a refusal',
            input: { connector: connector.id, source, config: changes, confirmedHosts, acceptedHostKeys },
          }
        : { status: 'none' },
  }
}
