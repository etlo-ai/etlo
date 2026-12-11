export const STAGED_MODEL_PREFIX = '__stage_'
export const THIS_PLACEHOLDER = /\{\{\s*this\s*\}\}/g

export type ModelCheckKind = 'unique' | 'not_null' | 'accepted_values' | 'sql'
export type ModelCheckOnFail = 'block' | 'warn'
export type AcceptedCheckValue = string | number | boolean

interface BaseModelCheck {
  id: string
  onFail: ModelCheckOnFail
}

interface UniqueModelCheck extends BaseModelCheck {
  kind: 'unique'
  columns: string[]
}

interface NotNullModelCheck extends BaseModelCheck {
  kind: 'not_null'
  columns: string[]
}

interface AcceptedValuesModelCheck extends BaseModelCheck {
  kind: 'accepted_values'
  column: string
  values: AcceptedCheckValue[]
}

interface SqlModelCheck extends BaseModelCheck {
  kind: 'sql'
  sql: string
  description?: string
}

export type ModelCheck = UniqueModelCheck | NotNullModelCheck | AcceptedValuesModelCheck | SqlModelCheck

export type ModelCheckInput =
  | (Omit<UniqueModelCheck, 'onFail' | 'columns'> & {
      columns?: string[]
      column?: string
      onFail?: ModelCheckOnFail
    })
  | (Omit<NotNullModelCheck, 'onFail' | 'columns'> & {
      columns?: string[]
      column?: string
      onFail?: ModelCheckOnFail
    })
  | (Omit<AcceptedValuesModelCheck, 'onFail'> & { onFail?: ModelCheckOnFail })
  | (Omit<SqlModelCheck, 'onFail'> & { onFail?: ModelCheckOnFail })

export interface ModelDimension {
  label?: string
  description?: string
  column?: string
}

export type ModelDimensions = Record<string, ModelDimension>

export interface ModelMetadata {
  description?: string
  timeColumn?: string
  dimensions?: ModelDimensions
  notes?: string
}

export type ModelSidecar =
  | { kind: 'none' }
  | ({ kind: 'valid'; checks: ModelCheck[]; partitionBy?: string } & ModelMetadata)
  | { kind: 'unreadable'; problem: string }

export interface ModelFile {
  name: string
  sql: string
  sidecar: ModelSidecar
}

export type ModelCheckHealth = 'none' | 'passing' | 'warning' | 'blocked'

interface ModelCheckOutcomeFields {
  id: string
  kind: ModelCheckKind
  onFail: ModelCheckOnFail
  durationMs: number
}

export type ModelCheckOutcome = ModelCheckOutcomeFields &
  (
    | { status: 'passed' }
    | {
        status: 'failed'
        offendingCount: number
        sampleRows: Record<string, unknown>[]
        samplesHidden: boolean
      }
    | { status: 'error'; error: string }
  )

export interface ModelCheckRun {
  model: string
  status: ModelCheckHealth
  ranAt: string
  durationMs: number
  heldLive: boolean
  sidecarError: string | null
  checks: ModelCheckOutcome[]
}

export interface ModelChecksDetail extends ModelMetadata {
  model: string
  status: ModelCheckHealth
  heldLive: boolean
  sidecarError: string | null
  ranAt: string | null
  durationMs: number
  definitions: ModelCheck[]
  checks: ModelCheckOutcome[]
  partitionBy?: string
}

export interface ModelChecksSnapshot {
  model: string
  sidecar: ModelSidecar
}

export interface ModelCheckChangeItem {
  model: string
  id: string
  kind: ModelCheckKind
  onFail: ModelCheckOnFail
  summary: string
}

export interface ModelCheckDowngrade {
  model: string
  id: string
  kind: ModelCheckKind
  summary: string
  from: 'block'
  to: 'warn'
}

export interface ModelCheckChanges {
  added: ModelCheckChangeItem[]
  removed: ModelCheckChangeItem[]
  downgraded: ModelCheckDowngrade[]
  edited: ModelCheckChangeItem[]
}

export interface DashboardBlockedModel {
  name: string
  table: string
  heldLive: boolean
  builtAt: string | null
}
