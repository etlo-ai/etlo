import {
  HttpError,
  parentFailureOf,
  redact,
  type CallHooks,
  type DiscoverRequest,
  type ParentFailure,
  type OptionsRequest,
  type ReadMessage,
  type ReadinessRequest,
  type ReadRequest,
  type SourceReadMessage,
  type SourceReadRequest,
} from '@etlo/connector-sdk'
import type { PageOp } from './page-channel.ts'
import type { LaunchTarget, SessionStart } from './session-start.ts'

export type ToConnector =
  | { type: 'start'; target: LaunchTarget; start: SessionStart; binaryPipe?: boolean }
  | (CallRequest & { type: 'call'; call: number; context: ContextRef })
  | { type: 'plannedRequests'; call: number }
  | { type: 'ack'; call: number }
  | { type: 'committed'; call: number; state: unknown }
  | { type: 'abort'; call: number; reason: WireError }
  | { type: 'answer'; question: number; error?: string; result?: unknown }
  | { type: 'stop'; reason: WireError }

export type CallMessage = Extract<ToConnector, { type: 'call' }>

export type FromConnector =
  | { type: 'ready' }
  | { type: 'started'; error?: WireError }
  | HookFired
  | { type: 'secretReplaced'; context: number; question: number; key: string; value: string }
  | { type: 'page'; question: number; op: PageOp }
  | { type: 'batch'; call: number; message: BatchMessage }
  | { type: 'batchJson'; call: number; json: string }
  | { type: 'batchBin'; call: number; seq: number }
  | { type: 'batchColumns'; call: number; frame: Uint8Array }
  | { type: 'done'; call: number; result?: unknown }
  | { type: 'failed'; call: number; error: WireError }
  | { type: 'crashed'; error: WireError }

export type BatchMessage = ReadMessage | SourceReadMessage

type WireSourceRead = Omit<SourceReadRequest, 'committed'>

export interface WireError {
  name: string
  message: string
  status?: number
  parentFailure?: ParentFailure
}

export type HookName = Exclude<keyof CallHooks, 'log' | 'debug'>

const OPTIONAL_HOOKS: Record<HookName, true> = {
  trace: true,
  waitingUntil: true,
  credentialObtained: true,
  secretReplaced: true,
  inspect: true,
  ruleMatched: true,
  partitionsRead: true,
  requestBudgetSpent: true,
}

export const HOOK_NAMES = Object.keys(OPTIONAL_HOOKS) as HookName[]

export type FiredHook = Exclude<keyof CallHooks, 'secretReplaced'>

export interface HookFired {
  type: 'hook'
  context: number
  hook: FiredHook
  args: unknown[]
}

export type CallRequest =
  | { method: 'check' | 'test' | 'account' | 'tables' }
  | { method: 'discover'; request: DiscoverRequest }
  | { method: 'read'; request: ReadRequest }
  | { method: 'readSource'; request: WireSourceRead }
  | { method: 'options'; request: OptionsRequest }
  | { method: 'readiness' | 'cleanUp'; request: ReadinessRequest }

export interface ContextRef {
  number: number
  hooks?: HookName[]
}

export function wireError(error: unknown): WireError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) }
  const status = (error as { status?: unknown }).status
  const wire: WireError = { name: error.name, message: error.message }
  if (typeof status === 'number') wire.status = status
  const parentFailure = parentFailureOf(error)
  if (parentFailure) wire.parentFailure = parentFailure
  return wire
}

export function errorFromWire(wire: WireError, secrets?: Record<string, string>) {
  const mask = (text: string) => (secrets ? redact(text, secrets) : text)
  const message = mask(wire.message)
  if (wire.status !== undefined) return new HttpError(wire.status, '', '', { message })
  const error = new Error(message)
  error.name = mask(wire.name)
  if (wire.parentFailure) {
    const { parent, error: parentError } = wire.parentFailure
    Object.assign(error, { parentFailure: { parent, error: mask(parentError) } })
  }
  return error
}
