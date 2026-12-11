import { z } from 'zod'
import {
  isFilterCondition,
  isSelectExcludeValue,
  NUMBER_FILTER_OPS,
  NUMBER_VALUE_OPS,
  TEXT_FILTER_OPS,
  TEXT_VALUE_OPS,
  UNARY_FILTER_OPS,
  type FilterConditionValue,
  type SelectExcludeValue,
  type SelectItemValue,
} from '../shared/filter-predicates.ts'
import type { FilterOperator, FilterValue } from '../shared/types.ts'

const FILTER_OPERATORS = [...TEXT_VALUE_OPS, ...NUMBER_VALUE_OPS, 'between', ...UNARY_FILTER_OPS] as const
const ALL_FILTER_OP_SET = new Set<string>(FILTER_OPERATORS)
const TEXT_VALUE_OP_SET = new Set<string>(TEXT_VALUE_OPS)
const NUMBER_VALUE_OP_SET = new Set<string>(NUMBER_VALUE_OPS)
const UNARY_OP_SET = new Set<string>(UNARY_FILTER_OPS)
const TEXT_OP_SET = new Set<string>(TEXT_FILTER_OPS)
const NUMBER_OP_SET = new Set<string>(NUMBER_FILTER_OPS)

const filterDefaultOperatorSchema = z.enum(FILTER_OPERATORS) satisfies z.ZodType<FilterOperator>
const filterOpValueSchema = z
  .string()
  .refine((op): op is FilterOperator => ALL_FILTER_OP_SET.has(op), 'Unknown filter operator')
const selectItemSchema = z.string().nullable()

interface RawFilterObjectDefault {
  exclude?: SelectItemValue[]
  op?: FilterOperator
  value?: string | number
  min?: number | null
  max?: number | null
}

function hasNoBounds(raw: RawFilterObjectDefault): boolean {
  return raw.min === undefined && raw.max === undefined
}

function isValidConditionFields(raw: RawFilterObjectDefault): boolean {
  const { op } = raw
  if (op === undefined) return false
  if (UNARY_OP_SET.has(op)) return raw.value === undefined && hasNoBounds(raw)
  if (op === 'between') return raw.value === undefined && raw.min !== undefined && raw.max !== undefined
  if (!hasNoBounds(raw)) return false
  if (TEXT_VALUE_OP_SET.has(op)) return typeof raw.value === 'string'
  return NUMBER_VALUE_OP_SET.has(op) && typeof raw.value === 'number'
}

function isValidFilterObjectDefault(
  raw: RawFilterObjectDefault,
): raw is SelectExcludeValue | FilterConditionValue {
  if (raw.exclude !== undefined) {
    return raw.op === undefined && raw.value === undefined && hasNoBounds(raw)
  }
  return isValidConditionFields(raw)
}

const filterObjectDefaultSchema = z
  .object({
    exclude: z.array(selectItemSchema).optional(),
    op: filterOpValueSchema.optional(),
    value: z.union([z.string(), z.number()]).optional(),
    min: z.number().nullable().optional(),
    max: z.number().nullable().optional(),
  })
  .strict()
  .refine(
    isValidFilterObjectDefault,
    'Use { exclude: [...] } for select, or { op, value? | min?, max? } for text/number (do not mix exclude with op)',
  ) satisfies z.ZodType<SelectExcludeValue | FilterConditionValue>

const filterDefaultSchema = z.union([
  z.string(),
  z.number(),
  z.array(selectItemSchema),
  filterObjectDefaultSchema,
  z.null(),
]) satisfies z.ZodType<FilterValue>

const filterFieldsSchema = z.object({
  id: z.string().describe('snake_case; {{id: col}}'),
  label: z.string(),
  type: z.enum(['date_range', 'select', 'text', 'number', 'grain']),
  default: filterDefaultSchema
    .optional()
    .describe(
      'val, [null], {exclude}, {op,...}; date_range: last_7|30|90_days, this|last_week|month|quarter, year_to_date, last_12_months, last_year, all_time, YYYY-MM-DD..YYYY-MM-DD',
    ),
  defaultOperator: filterDefaultOperatorSchema.optional().describe('text/number op'),
  follows: z.string().optional().describe('grain: date_range id'),
  multiple: z.boolean().optional().describe('select: multi-value'),
  options: z
    .union([
      z.string(),
      z.array(z.union([z.string(), z.object({ value: z.string(), label: z.string().optional() })])),
    ])
    .optional()
    .describe('select: SQL or value list'),
})

function addFilterIssue(ctx: z.RefinementCtx, field: 'default' | 'defaultOperator', message: string): void {
  ctx.addIssue({ code: 'custom', path: [field], message })
}

function checkDefaultOperator(filter: z.infer<typeof filterFieldsSchema>, ctx: z.RefinementCtx): void {
  const op = filter.defaultOperator
  if (op === undefined) return
  if (filter.type === 'text') {
    if (!TEXT_OP_SET.has(op)) {
      addFilterIssue(ctx, 'defaultOperator', `defaultOperator must be one of ${TEXT_FILTER_OPS.join(', ')}`)
    }
    return
  }
  if (filter.type === 'number') {
    if (!NUMBER_OP_SET.has(op)) {
      addFilterIssue(ctx, 'defaultOperator', `defaultOperator must be one of ${NUMBER_FILTER_OPS.join(', ')}`)
    }
    return
  }
  addFilterIssue(ctx, 'defaultOperator', 'defaultOperator only applies to text and number filters')
}

function checkSelectDefault(value: FilterValue, multiple: boolean, ctx: z.RefinementCtx): void {
  if (typeof value === 'string' || typeof value === 'number') return
  if (Array.isArray(value)) {
    if (!multiple && value.length > 1) {
      addFilterIssue(ctx, 'default', 'only one default value allowed when multiple is not true')
    }
    return
  }
  if (isSelectExcludeValue(value)) {
    if (!multiple && value.exclude.length > 1) {
      addFilterIssue(ctx, 'default', 'only one excluded value allowed when multiple is not true')
    }
    return
  }
  addFilterIssue(ctx, 'default', 'select default must be a string, list of strings/null, or { exclude }')
}

function checkBetweenDefaultBounds(min: number | null, max: number | null, ctx: z.RefinementCtx): void {
  if (min === null && max === null) {
    addFilterIssue(ctx, 'default', 'between default requires min or max')
  } else if (min !== null && max !== null && min > max) {
    addFilterIssue(ctx, 'default', `between min (${min}) cannot exceed max (${max})`)
  }
}

function checkNumberDefault(value: FilterValue, ctx: z.RefinementCtx): void {
  if (typeof value === 'number') return
  if (typeof value === 'string') {
    if (value.trim() === '' || !Number.isFinite(Number(value))) {
      addFilterIssue(ctx, 'default', `number default "${value}" is not a finite number`)
    }
    return
  }
  if (!isFilterCondition(value) || !NUMBER_OP_SET.has(value.op)) {
    addFilterIssue(ctx, 'default', 'number default must be a number or number operator condition')
    return
  }
  if (value.op === 'between') checkBetweenDefaultBounds(value.min, value.max, ctx)
}

function checkTextDefault(value: FilterValue, ctx: z.RefinementCtx): void {
  if (typeof value === 'string' || typeof value === 'number') return
  if (!isFilterCondition(value) || !TEXT_OP_SET.has(value.op)) {
    addFilterIssue(ctx, 'default', 'text default must be a string or text operator condition')
  }
}

function checkFilterShape(filter: z.infer<typeof filterFieldsSchema>, ctx: z.RefinementCtx): void {
  checkDefaultOperator(filter, ctx)
  const value = filter.default
  if (value === undefined || value === null) return
  switch (filter.type) {
    case 'select':
      checkSelectDefault(value, filter.multiple === true, ctx)
      return
    case 'number':
      checkNumberDefault(value, ctx)
      return
    case 'text':
      checkTextDefault(value, ctx)
      return
    case 'date_range':
    case 'grain':
      if (typeof value !== 'string') {
        addFilterIssue(ctx, 'default', `${filter.type} default must be a string`)
      }
  }
}

export const filterShape = filterFieldsSchema.superRefine(checkFilterShape)
