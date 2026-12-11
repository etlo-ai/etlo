import { z } from 'zod'
import type {
  ModelCheck,
  ModelCheckInput,
  ModelCheckKind,
  ModelCheckOnFail,
  ModelDimension,
  ModelDimensions,
  ModelMetadata,
} from '../shared/model-checks.ts'

const HAS_THIS_PLACEHOLDER = /\{\{\s*this\s*\}\}/

const checkIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,62}$/, 'must be a lowercase slug (letters, digits, underscores, hyphens)')

const columnNameSchema = z.string().trim().min(1, 'column name must not be empty')

export const partitionBySchema = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_]{0,127}$/,
    'must be a plain column name (letters, digits, underscores, starting with a letter or underscore)',
  )

const dimensionKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, 'must be a lowercase snake_case dimension key')

const modelDimensionSchema: z.ZodType<ModelDimension> = z
  .object({
    label: z.string().trim().min(1, 'label must not be empty').max(120).optional(),
    description: z.string().trim().min(1, 'description must not be empty').max(500).optional(),
    column: partitionBySchema.optional(),
  })
  .strict()

export const modelDimensionsSchema: z.ZodType<ModelDimensions> = z
  .record(dimensionKeySchema, modelDimensionSchema)
  .refine(
    (dims) => Object.keys(dims).length > 0,
    'dimensions must declare at least one entry (pass null to clear)',
  )

export const modelDescriptionSchema = z.string().trim().min(1, 'description must not be empty').max(500)
export const modelNotesSchema = z.string().trim().min(1, 'notes must not be empty').max(2000)
const onFailSchema = z.enum(['block', 'warn'])
const acceptedValueSchema = z.union([z.string(), z.number().finite(), z.boolean()])

function checkColumnsRefinement(val: { columns?: string[]; column?: string }, ctx: z.RefinementCtx): void {
  if (!val.columns && !val.column) {
    ctx.addIssue({ code: 'custom', path: ['columns'], message: 'must list at least one column' })
  } else if (val.columns && val.column) {
    ctx.addIssue({
      code: 'custom',
      path: ['column'],
      message: 'pass either columns or column, not both',
    })
  }
}

const uniqueCheckSchema = z
  .object({
    id: checkIdSchema,
    kind: z.literal('unique'),
    columns: z
      .array(columnNameSchema)
      .min(1, 'must list at least one column')
      .optional()
      .describe('Array of column names (e.g. ["order_id"])'),
    column: columnNameSchema.optional().describe('Single column shorthand (same as columns: [column])'),
    onFail: onFailSchema.optional(),
  })
  .strict()
  .superRefine(checkColumnsRefinement)

const notNullCheckSchema = z
  .object({
    id: checkIdSchema,
    kind: z.literal('not_null'),
    columns: z
      .array(columnNameSchema)
      .min(1, 'must list at least one column')
      .optional()
      .describe('Array of column names (e.g. ["id", "amount"])'),
    column: columnNameSchema.optional().describe('Single column shorthand (same as columns: [column])'),
    onFail: onFailSchema.optional(),
  })
  .strict()
  .superRefine(checkColumnsRefinement)

const acceptedValuesCheckSchema = z
  .object({
    id: checkIdSchema,
    kind: z.literal('accepted_values'),
    column: columnNameSchema,
    values: z.array(acceptedValueSchema).min(1, 'must list at least one accepted value'),
    onFail: onFailSchema.optional(),
  })
  .strict()

const sqlCheckSchema = z
  .object({
    id: checkIdSchema,
    kind: z.literal('sql'),
    sql: z
      .string()
      .trim()
      .min(1, 'sql must not be empty')
      .refine((sql) => HAS_THIS_PLACEHOLDER.test(sql), 'sql check must reference {{this}}'),
    description: z.string().trim().min(1, 'description must not be empty').max(200).optional(),
    onFail: onFailSchema.optional(),
  })
  .strict()

const modelCheckInputSchema: z.ZodType<ModelCheckInput> = z.discriminatedUnion('kind', [
  uniqueCheckSchema,
  notNullCheckSchema,
  acceptedValuesCheckSchema,
  sqlCheckSchema,
])

export const modelChecksListSchema = z.array(modelCheckInputSchema).superRefine((checks, ctx) => {
  const seen = new Set<string>()
  checks.forEach((check, index) => {
    if (seen.has(check.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [index, 'id'],
        message: `Duplicate check id "${check.id}"`,
      })
    }
    seen.add(check.id)
  })
})

const modelChecksFileSchema = z
  .object({
    checks: modelChecksListSchema.optional(),
    partitionBy: partitionBySchema.optional(),
    description: modelDescriptionSchema.optional(),
    timeColumn: partitionBySchema.optional(),
    dimensions: z.record(dimensionKeySchema, modelDimensionSchema).optional(),
    notes: modelNotesSchema.optional(),
  })
  .strict()
  .refine(
    (file) =>
      file.checks !== undefined ||
      file.partitionBy !== undefined ||
      file.description !== undefined ||
      file.timeColumn !== undefined ||
      file.dimensions !== undefined ||
      file.notes !== undefined,
    'must declare checks, partitionBy, description, timeColumn, dimensions, or notes',
  )

function defaultOnFail(kind: ModelCheckKind): ModelCheckOnFail {
  switch (kind) {
    case 'unique':
    case 'not_null':
      return 'block'
    case 'accepted_values':
    case 'sql':
      return 'warn'
  }
}

function checkColumnsOf(input: { columns?: string[]; column?: string }): string[] {
  if (input.columns) return input.columns
  if (input.column) return [input.column]
  throw new Error('Model check requires columns or column')
}

function normalizeModelCheck(input: ModelCheckInput): ModelCheck {
  const onFail = input.onFail ?? defaultOnFail(input.kind)
  switch (input.kind) {
    case 'unique':
      return { id: input.id, kind: 'unique', columns: checkColumnsOf(input), onFail }
    case 'not_null':
      return { id: input.id, kind: 'not_null', columns: checkColumnsOf(input), onFail }
    case 'accepted_values':
      return { id: input.id, kind: 'accepted_values', column: input.column, values: input.values, onFail }
    case 'sql':
      return {
        id: input.id,
        kind: 'sql',
        sql: input.sql,
        ...(input.description === undefined ? {} : { description: input.description }),
        onFail,
      }
  }
}

function fieldPath(path: PropertyKey[]) {
  let text = ''
  for (const key of path) {
    if (typeof key === 'number') text += `[${key}]`
    else text += text === '' ? String(key) : `.${String(key)}`
  }
  return text
}

function formatZodIssues(issues: readonly z.core.$ZodIssue[]) {
  return issues
    .map((issue) => {
      const field = fieldPath(issue.path)
      return field === '' ? issue.message : `${field}: ${issue.message}`
    })
    .join('; ')
}

export function parseModelChecks(checks: readonly ModelCheckInput[]): ModelCheck[] {
  const parsed = modelChecksListSchema.safeParse(checks)
  if (!parsed.success) {
    throw new Error(`Invalid model checks: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data.map(normalizeModelCheck)
}

export function parsePartitionBy(column: string): string {
  const parsed = partitionBySchema.safeParse(column)
  if (!parsed.success) {
    throw new Error(`Invalid partitionBy: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

export function parseTimeColumn(column: string): string {
  const parsed = partitionBySchema.safeParse(column)
  if (!parsed.success) {
    throw new Error(`Invalid timeColumn: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

export function parseModelDescription(description: string): string {
  const parsed = modelDescriptionSchema.safeParse(description)
  if (!parsed.success) {
    throw new Error(`Invalid model description: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

export function parseModelNotes(notes: string): string {
  const parsed = modelNotesSchema.safeParse(notes)
  if (!parsed.success) {
    throw new Error(`Invalid model notes: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

function normalizeDimensions(dimensions: ModelDimensions | undefined): ModelDimensions | undefined {
  if (!dimensions) return undefined
  const entries = Object.entries(dimensions)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries)
}

export function parseModelDimensions(dimensions: ModelDimensions): ModelDimensions {
  const parsed = modelDimensionsSchema.safeParse(dimensions)
  if (!parsed.success) {
    throw new Error(`Invalid model dimensions: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

export function pickModelMetadata(source: ModelMetadata): ModelMetadata {
  const dimensions = normalizeDimensions(source.dimensions)
  return {
    ...(source.description === undefined ? {} : { description: source.description }),
    ...(source.timeColumn === undefined ? {} : { timeColumn: source.timeColumn }),
    ...(dimensions === undefined ? {} : { dimensions }),
    ...(source.notes === undefined ? {} : { notes: source.notes }),
  }
}

function hasModelMetadata(metadata: ModelMetadata): boolean {
  return (
    metadata.description !== undefined ||
    metadata.timeColumn !== undefined ||
    metadata.dimensions !== undefined ||
    metadata.notes !== undefined
  )
}

type ModelChecksRead = ({ checks: ModelCheck[]; partitionBy?: string } & ModelMetadata) | { wrong: string }

export function readModelChecksFile(text: string): ModelChecksRead {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { wrong: 'it is not valid JSON' }
  }
  const shaped = modelChecksFileSchema.safeParse(value)
  if (!shaped.success) return { wrong: formatZodIssues(shaped.error.issues) }
  const checks = (shaped.data.checks ?? []).map(normalizeModelCheck)
  const metadata = pickModelMetadata(shaped.data)
  return {
    checks,
    ...(shaped.data.partitionBy === undefined ? {} : { partitionBy: shaped.data.partitionBy }),
    ...metadata,
  }
}

export interface SaveModelSidecarInput {
  checks?: readonly ModelCheckInput[] | null
  partitionBy?: string | null
  description?: string | null
  timeColumn?: string | null
  dimensions?: ModelDimensions | null
  notes?: string | null
}

export type SidecarWrite =
  | { kind: 'keep' }
  | { kind: 'delete' }
  | { kind: 'write'; checks: ModelCheck[]; partitionBy?: string; metadata: ModelMetadata }

export function hasSidecarChanges(options: SaveModelSidecarInput): boolean {
  return (
    options.checks !== undefined ||
    options.partitionBy !== undefined ||
    options.description !== undefined ||
    options.timeColumn !== undefined ||
    options.dimensions !== undefined ||
    options.notes !== undefined
  )
}

function resolveOptional<T>(
  input: T | null | undefined,
  existing: T | undefined,
  parse: (value: T) => T,
): T | undefined {
  if (input === undefined) return existing
  if (input === null) return undefined
  return parse(input)
}

function resolveChecks(
  input: readonly ModelCheckInput[] | null | undefined,
  existing: ModelCheck[],
): ModelCheck[] {
  if (input === undefined) return existing
  if (input === null) return []
  return parseModelChecks(input)
}

function resolveMetadata(options: SaveModelSidecarInput, existing: ModelMetadata | undefined): ModelMetadata {
  return pickModelMetadata({
    description: resolveOptional(options.description, existing?.description, parseModelDescription),
    timeColumn: resolveOptional(options.timeColumn, existing?.timeColumn, parseTimeColumn),
    dimensions: resolveOptional(options.dimensions, existing?.dimensions, parseModelDimensions),
    notes: resolveOptional(options.notes, existing?.notes, parseModelNotes),
  })
}

export function buildSidecarWrite(
  options: SaveModelSidecarInput,
  existing: ({ checks: ModelCheck[]; partitionBy?: string } & ModelMetadata) | undefined,
): SidecarWrite {
  const checks = resolveChecks(options.checks, existing?.checks ?? [])
  const partitionBy = resolveOptional(options.partitionBy, existing?.partitionBy, parsePartitionBy)
  const metadata = resolveMetadata(options, existing)
  if (checks.length === 0 && partitionBy === undefined && !hasModelMetadata(metadata)) {
    return { kind: 'delete' }
  }
  return { kind: 'write', checks, ...(partitionBy === undefined ? {} : { partitionBy }), metadata }
}

export function formatModelChecksFile(
  checks: readonly ModelCheck[],
  partitionBy?: string,
  metadata: ModelMetadata = {},
): string {
  const meta = pickModelMetadata(metadata)
  const payload = {
    ...meta,
    ...(partitionBy === undefined ? {} : { partitionBy }),
    ...(checks.length > 0 || (!hasModelMetadata(meta) && partitionBy === undefined) ? { checks } : {}),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}
