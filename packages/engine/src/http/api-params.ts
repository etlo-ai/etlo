import { z } from 'zod'
import { filterValuesSchema } from '../dashboards/filters.ts'

function jsonParam<T extends z.ZodType>(schema: T, example: string) {
  return z
    .string()
    .transform((raw, ctx) => {
      try {
        return JSON.parse(raw) as unknown
      } catch {
        ctx.addIssue({ code: 'custom', message: `must be JSON, e.g. ${example}` })
        return z.NEVER
      }
    })
    .pipe(schema)
}

export const filtersParam = jsonParam(filterValuesSchema, '{"period":"last_30_days"}').optional()

export const setupInputSchema = z.object({ name: z.string().min(1), email: z.string(), password: z.string() })
