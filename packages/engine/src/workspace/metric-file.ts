import { GRAINS, parsePeriod } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { MAX_DERIVED_METRIC_LEGS, METRIC_TIME_MODES, type MetricDef } from '../shared/metrics.ts'
import { MAX_DECIMALS, MAX_UNIT } from '../shared/types.ts'
import { partitionBySchema } from './model-checks-file.ts'

const slugSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,62}$/, 'must use lowercase letters, digits, and underscores')

const grainSchema = z.enum(GRAINS)
const timeModeSchema = z.enum(METRIC_TIME_MODES)
const formatSchema = z.enum(['number', 'currency', 'percent'])

const periodSchema = z
  .string()
  .trim()
  .min(1, 'defaultPeriod must not be empty')
  .superRefine((value, ctx) => {
    const parsed = parsePeriod(value)
    if (parsed.kind === 'problem') {
      ctx.addIssue({ code: 'custom', message: parsed.problem })
    }
  })

const dimensionsListSchema = z
  .array(slugSchema)
  .max(100)
  .superRefine((dims, ctx) => {
    const seen = new Set<string>()
    dims.forEach((dim, index) => {
      if (seen.has(dim)) {
        ctx.addIssue({ code: 'custom', path: [index], message: `Duplicate dimension "${dim}"` })
      }
      seen.add(dim)
    })
  })

const derivedLegsSchema = z.record(slugSchema, slugSchema).superRefine((legs, ctx) => {
  const count = Object.keys(legs).length
  if (count < 2) {
    ctx.addIssue({ code: 'custom', message: 'Derived metrics must declare at least 2 input metrics' })
  }
  if (count > MAX_DERIVED_METRIC_LEGS) {
    ctx.addIssue({
      code: 'custom',
      message: `Derived metrics accept at most ${MAX_DERIVED_METRIC_LEGS} input metrics`,
    })
  }
})

const SINGLE_MODEL_ONLY_FIELDS = ['rows', 'timeColumn', 'dimensions', 'timeMode'] as const

const metricBodyObject = z.object({
  label: z.string().trim().min(1, 'label must not be empty').max(120),
  model: slugSchema.optional(),
  metrics: derivedLegsSchema.optional(),
  sql: z.string().trim().min(1, 'sql must not be empty').max(4000),
  rows: z.string().trim().min(1, 'rows must not be empty').max(4000).optional(),
  description: z.string().trim().min(1, 'description must not be empty').max(500).optional(),
  synonyms: z.array(z.string().trim().min(1, 'synonym must not be empty').max(80)).max(20).optional(),
  category: z.string().trim().min(1, 'category must not be empty').max(80).optional(),
  timeColumn: partitionBySchema.optional(),
  dimensions: dimensionsListSchema.optional(),
  timeMode: timeModeSchema.optional(),
  defaultGrain: grainSchema.optional(),
  defaultPeriod: periodSchema.optional(),
  target: z.number().finite('target must be a finite number').optional(),
  format: formatSchema.optional(),
  decimals: z.number().int().min(0).max(MAX_DECIMALS).optional(),
  compact: z.boolean().optional(),
  unit: z.string().trim().min(1, 'unit must not be empty').max(MAX_UNIT).optional(),
  lowerIsBetter: z.boolean().optional(),
})

type RawMetricBody = z.infer<typeof metricBodyObject>

function checkMetricShape(value: RawMetricBody, ctx: z.RefinementCtx) {
  const hasModel = value.model !== undefined
  const hasMetrics = value.metrics !== undefined
  if (hasModel && hasMetrics) {
    ctx.addIssue({
      code: 'custom',
      message: 'Metric cannot set both "model" and "metrics"; choose single-model or derived',
    })
    return
  }
  if (!hasModel && !hasMetrics) {
    ctx.addIssue({
      code: 'custom',
      message: 'Metric must set either "model" (single-model metric) or "metrics" (derived metric)',
    })
    return
  }
  if (!hasMetrics) return
  for (const field of SINGLE_MODEL_ONLY_FIELDS) {
    if (value[field] !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: [field],
        message: `Derived metrics cannot set "${field}" (only single-model metrics declare it)`,
      })
    }
  }
}

export const metricBodySchema = metricBodyObject.strict().superRefine(checkMetricShape)

const MAX_FILTER_VALUES = 100
const MAX_FILTER_TEXT = 500
const GRAIN_INPUTS = [...GRAINS, 'auto'] as const
const COMPARISON_KINDS = ['previous', 'year_ago'] as const
const scalarFilterSchema = z.union([z.string().max(MAX_FILTER_TEXT), z.number().finite(), z.boolean()])

export const metricQueryOptionsSchema = z
  .object({
    period: z.string().trim().min(1).nullable().optional(),
    grain: z.enum(GRAIN_INPUTS).nullable().optional(),
    breakdown: z.string().trim().min(1).optional(),
    filters: z
      .record(
        z.string(),
        z.union([scalarFilterSchema, z.array(scalarFilterSchema).min(1).max(MAX_FILTER_VALUES)]),
      )
      .optional(),
    compare: z.enum(COMPARISON_KINDS).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  })
  .strict()

const metricFileObjectSchema = metricBodyObject
  .extend({ id: slugSchema })
  .strict()
  .superRefine(checkMetricShape)

// oxlint-disable-next-line etlo/no-double-cast -- zod strict superRefine narrows to MetricDef checked by checkMetricShape
export const metricFileSchema = metricFileObjectSchema as unknown as z.ZodType<MetricDef>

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

export function parseMetricDef(input: unknown): MetricDef {
  const parsed = metricFileSchema.safeParse(input)
  if (!parsed.success) {
    throw new Error(`Invalid metric definition: ${formatZodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

type MetricFileRead = { metric: MetricDef } | { wrong: string }

function readMetricFile(text: string): MetricFileRead {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { wrong: 'it is not valid JSON' }
  }
  const parsed = metricFileSchema.safeParse(value)
  if (!parsed.success) return { wrong: formatZodIssues(parsed.error.issues) }
  return { metric: parsed.data }
}

function formatMetricFile(metric: MetricDef): string {
  return `${JSON.stringify(metric, null, 2)}\n`
}

async function refuseMetricSymlink(path: string, id: string, action: 'read' | 'write') {
  const found = await lstat(path).catch(() => null)
  if (!found?.isSymbolicLink()) return
  const advice = action === 'write' ? '; delete it, then save again' : ''
  throw new Error(`metrics/${id}.json is a link, not a file${advice}`)
}

function unreadableMetricProblem(id: string, wrong: string) {
  return `metrics/${id}.json is not a metric this version of Etlo reads: ${wrong}. Fix the file, or undo the change that broke it in History.`
}

export type MetricEntry = { metric: MetricDef } | { id: string; problem: string }

export async function readMetricEntry(path: string): Promise<MetricEntry> {
  const id = basename(path, '.json')
  let text: string
  try {
    await refuseMetricSymlink(path, id, 'read')
    text = await readFile(path, 'utf8')
  } catch (caught) {
    return { id, problem: unreadableMetricProblem(id, errorMessage(caught)) }
  }
  const read = readMetricFile(text)
  if (!('metric' in read)) return { id, problem: unreadableMetricProblem(id, read.wrong) }
  if (read.metric.id !== id) {
    const wrong = `its id is "${read.metric.id}", not "${id}" (rename the file to ${read.metric.id}.json or change its id to "${id}")`
    return { id, problem: unreadableMetricProblem(id, wrong) }
  }
  return { metric: read.metric }
}

export async function writeMetricFileIn(dir: string, metric: MetricDef): Promise<MetricDef> {
  const parsed = parseMetricDef(metric)
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${parsed.id}.json`)
  await refuseMetricSymlink(path, parsed.id, 'write')
  await writeFile(path, formatMetricFile(parsed))
  return parsed
}

export async function deleteMetricFileIn(dir: string, id: string) {
  await rm(join(dir, `${id}.json`), { force: true })
}
