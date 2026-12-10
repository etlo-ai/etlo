import { isFilterConditionValue } from '~/features/dashboard/filters/filter-reading'
import type {
  DashboardFilter,
  FilterOperator,
  FilterValue,
  NumberFilterOp,
  TextFilterOp,
  UnaryFilterOp,
} from '~/lib/engine'
import { createStore } from '~/lib/store'

export const TEXT_OPERATOR_ITEMS: readonly { op: TextFilterOp; label: string }[] = [
  { op: 'is', label: 'Is' },
  { op: 'is_not', label: 'Is not' },
  { op: 'contains', label: 'Contains' },
  { op: 'does_not_contain', label: 'Does not contain' },
  { op: 'starts_with', label: 'Starts with' },
  { op: 'is_empty', label: 'Is empty' },
  { op: 'is_not_empty', label: 'Is not empty' },
]

export const NUMBER_OPERATOR_ITEMS: readonly { op: NumberFilterOp; label: string }[] = [
  { op: 'eq', label: 'Equals' },
  { op: 'neq', label: 'Not equal to' },
  { op: 'gt', label: 'Greater than' },
  { op: 'gte', label: 'At least' },
  { op: 'lt', label: 'Less than' },
  { op: 'lte', label: 'At most' },
  { op: 'between', label: 'Between' },
  { op: 'is_empty', label: 'Is empty' },
  { op: 'is_not_empty', label: 'Is not empty' },
]

export function isUnaryOp(op: FilterOperator): op is UnaryFilterOp {
  return op === 'is_empty' || op === 'is_not_empty'
}

export function defaultOperatorFor(
  filter: Pick<DashboardFilter, 'type' | 'defaultOperator'>,
): FilterOperator {
  if (filter.type === 'number') {
    const valid = NUMBER_OPERATOR_ITEMS.some((item) => item.op === filter.defaultOperator)
    return valid && filter.defaultOperator ? filter.defaultOperator : 'eq'
  }
  const valid = TEXT_OPERATOR_ITEMS.some((item) => item.op === filter.defaultOperator)
  return valid && filter.defaultOperator ? filter.defaultOperator : 'is'
}

export interface ConditionDraftFields {
  op: FilterOperator
  text: string
  min: string
  max: string
}

export interface ConditionFilterState extends ConditionDraftFields {
  open: boolean
}

function conditionDraftFromObject(value: Extract<FilterValue, { op: FilterOperator }>): ConditionDraftFields {
  if (value.op === 'is_empty' || value.op === 'is_not_empty') {
    return { op: value.op, text: '', min: '', max: '' }
  }
  if (value.op === 'between') {
    return {
      op: 'between',
      text: '',
      min: value.min === null ? '' : String(value.min),
      max: value.max === null ? '' : String(value.max),
    }
  }
  return { op: value.op, text: String(value.value), min: '', max: '' }
}

export function conditionDraftFromValue(
  filter: Pick<DashboardFilter, 'type' | 'defaultOperator'>,
  value: FilterValue,
): ConditionDraftFields {
  const fallbackOp = defaultOperatorFor(filter)
  if (value === null) return { op: fallbackOp, text: '', min: '', max: '' }
  if (typeof value === 'string' || typeof value === 'number') {
    return { op: filter.type === 'number' ? 'eq' : 'is', text: String(value), min: '', max: '' }
  }
  return isFilterConditionValue(value)
    ? conditionDraftFromObject(value)
    : { op: fallbackOp, text: '', min: '', max: '' }
}

export type EvaluatedCondition = { ok: true; value: FilterValue } | { ok: false; error: string }

function parseOptionalBound(raw: string): { ok: true; value: number | null } | { ok: false } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? { ok: true, value: parsed } : { ok: false }
}

function evaluateBetweenDraft(minRaw: string, maxRaw: string): EvaluatedCondition {
  const min = parseOptionalBound(minRaw)
  if (!min.ok) return { ok: false, error: 'Enter a valid minimum.' }
  const max = parseOptionalBound(maxRaw)
  if (!max.ok) return { ok: false, error: 'Enter a valid maximum.' }
  if (min.value === null && max.value === null) return { ok: true, value: null }
  if (min.value !== null && max.value !== null && min.value > max.value) {
    return { ok: false, error: 'Minimum cannot exceed maximum.' }
  }
  return { ok: true, value: { op: 'between', min: min.value, max: max.value } }
}

function evaluateNumberDraft(draft: ConditionDraftFields): EvaluatedCondition {
  if (draft.op === 'between') return evaluateBetweenDraft(draft.min, draft.max)
  const trimmed = draft.text.trim()
  if (trimmed === '') return { ok: true, value: null }
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed)) return { ok: false, error: 'Enter a valid number.' }
  if (draft.op === 'eq') return { ok: true, value: parsed }
  return {
    ok: true,
    value: { op: draft.op as Exclude<NumberFilterOp, 'between' | UnaryFilterOp>, value: parsed },
  }
}

function evaluateTextDraft(draft: ConditionDraftFields): EvaluatedCondition {
  const trimmed = draft.text.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (draft.op === 'is') return { ok: true, value: trimmed }
  return { ok: true, value: { op: draft.op as Exclude<TextFilterOp, UnaryFilterOp>, value: trimmed } }
}

export function evaluateConditionDraft(
  type: 'text' | 'number',
  draft: ConditionDraftFields,
): EvaluatedCondition {
  if (isUnaryOp(draft.op)) return { ok: true, value: { op: draft.op } }
  return type === 'number' ? evaluateNumberDraft(draft) : evaluateTextDraft(draft)
}

export function createConditionFilterStore(
  filter: Pick<DashboardFilter, 'type' | 'defaultOperator'>,
  initialValue: FilterValue,
) {
  const initial: ConditionFilterState = { open: false, ...conditionDraftFromValue(filter, initialValue) }
  return createStore(initial, (read, publish) => ({
    setOpen: (
      open: boolean,
      currentFilter: Pick<DashboardFilter, 'type' | 'defaultOperator'>,
      currentValue: FilterValue,
    ) => {
      if (!open) {
        const current = read()
        if (!current.open) return
        publish({ ...current, open: false })
        return
      }
      if (read().open) return
      publish({ open: true, ...conditionDraftFromValue(currentFilter, currentValue) })
    },
    close: () => {
      const current = read()
      if (!current.open) return
      publish({ ...current, open: false })
    },
    setOp: (op: FilterOperator) => {
      const current = read()
      if (current.op === op) return
      publish({ ...current, op })
    },
    setText: (text: string) => {
      const current = read()
      if (current.text === text) return
      publish({ ...current, text })
    },
    setMin: (min: string) => {
      const current = read()
      if (current.min === min) return
      publish({ ...current, min })
    },
    setMax: (max: string) => {
      const current = read()
      if (current.max === max) return
      publish({ ...current, max })
    },
  }))
}
