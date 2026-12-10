import type { ConnectorContext } from '../connector.ts'

type TextMap = Record<string, string>
type ValueMap = Record<string, unknown>

export interface ExpressionInput {
  config: ValueMap
  secrets: TextMap
  partition: ValueMap
  discovered?: { fields: { source: string; column: string; type: string }[] }
  item?: unknown
  response?: unknown
  headers?: TextMap
  lastRecord?: unknown
  firstPage?: boolean
  record?: unknown
  window?: { start?: string; end?: string }
  cursor?: string | number
  job?: unknown
  jobHeaders?: TextMap
  export?: unknown
  exportHeaders?: TextMap
  credentialObtained?: ConnectorContext['credentialObtained']
  withheldSecrets?: TextMap
}

export interface RecordsInput {
  config: ValueMap
  partition: ValueMap
  response: unknown
  headers: TextMap
  window?: { start?: string; end?: string }
  item?: unknown
}

export interface ExpressionReference {
  scope: string
  key?: string
}

export const PAGE_SCOPES = ['response', 'headers', 'lastRecord']

export const PARAM_SCOPES = ['firstPage']

export const COMPUTED_SCOPES = ['record', 'window']

export const RECORDS_HOOK_SCOPES = ['response', 'headers', 'window']

export const FILE_URL_SCOPES = ['response', 'headers']

export const DISCOVERED_SCOPES = ['discovered']

export const ITEM_SCOPES = ['item']

export const LONE_EXPRESSION = 'one {{ }} expression, with no text around it'

export const SCOPES = ['config', 'secrets', 'partition']

export const knownScope = (scope: string, extra: readonly string[] = []) =>
  SCOPES.includes(scope) || extra.includes(scope)
