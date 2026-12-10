import { GRAINS, parseDay } from '@etlo/calendar'
import { z } from 'zod'
import { widgetTypeShape } from '../workspace/dashboard-shape.ts'
import { exploreCalculationSchema, exploreComparisonSchema } from './explore-availability.ts'
import { filterValuesSchema } from './filters.ts'
import { exploreNarrowingSchema, exploreValueSchema } from './rows-behind/index.ts'

const dayStringSchema = z.string().refine((value) => parseDay(value) !== null)

const clickedPointSchema = z.object({
  x: exploreValueSchema.optional(),
  series: exploreValueSchema.optional(),
  comparison: z.boolean().optional(),
  value: exploreValueSchema.optional(),
  comparisonValue: exploreValueSchema.optional(),
  comparisonBucket: dayStringSchema.optional(),
})

export const exploreViewSchema = z.object({
  widgetId: z.string(),
  filters: filterValuesSchema.optional(),
  grain: z.enum(GRAINS).optional(),
  breakdown: z.string().nullable().optional(),
  narrowings: z.array(exploreNarrowingSchema).optional(),
  chartType: widgetTypeShape.optional(),
  comparison: exploreComparisonSchema.nullable().optional(),
  calculation: exploreCalculationSchema.nullable().optional(),
  paceTarget: z.number().finite().nullable().optional(),
  point: clickedPointSchema.optional(),
})

export type ExploreView = z.infer<typeof exploreViewSchema>

export const EXPLORE_VIEW_EXPECTED =
  'explore view is not { widgetId, filters?, grain?, breakdown?, narrowings?, chartType?, comparison?, calculation?, paceTarget?, point? }'
