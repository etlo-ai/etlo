import { z } from 'zod'
import {
  MAX_DECIMALS,
  MAX_DESCRIPTION,
  MAX_UNIT,
  MAX_WIDGET_METRICS,
  METRIC_WIDGET_TYPES,
  MULTI_METRIC_WIDGET_TYPES,
  WIDGET_PALETTES,
} from '../shared/types.ts'
import { filterShape } from './filter-shape.ts'

export { filterShape }

const format = z.enum(['number', 'currency', 'percent'])
const blockWidth = z.enum(['full', 'two_thirds', 'half', 'third', 'quarter'])
const numberStyle = {
  decimals: z
    .number()
    .int()
    .min(0)
    .max(MAX_DECIMALS)
    .optional()
    .describe(`Digits after the decimal point, 0 to ${MAX_DECIMALS}`),
  compact: z
    .boolean()
    .optional()
    .describe(
      'true: always short ("$29.5M"); false: always in full; unset: short only where it does not fit',
    ),
  unit: z
    .string()
    .min(1)
    .max(MAX_UNIT)
    .optional()
    .describe('A short word after a plain number, e.g. "deals" or "ms"; not with currency or percent'),
}

const textBlockSchema = z.object({
  id: z.string().describe('lowercase snake_case, unique among all blocks of the dashboard'),
  type: z.literal('text'),
  markdown: z.string().describe('Markdown: a "## Heading", a sentence of context, a list'),
  width: blockWidth.optional().describe('Default full'),
})

export const widgetTypeShape = z.enum([
  'kpi',
  'bar',
  'line',
  'area',
  'pie',
  'table',
  'pivot',
  'funnel',
  'waterfall',
  'scatter',
  'cohort',
])

const widgetGrainShape = z.enum(['day', 'week', 'month', 'quarter', 'year', 'auto']).nullable()

const widgetFieldsSchema = z.object({
  id: z.string().describe('lowercase snake_case, unique among all blocks of the dashboard'),
  title: z
    .string()
    .optional()
    .describe('Widget title; optional for metric widgets (defaults to metric label)'),
  description: z.string().optional(),
  type: widgetTypeShape,
  sql: z
    .string()
    .optional()
    .describe(
      'One DuckDB SELECT (mutually exclusive with metric/metrics). SQL KPIs must return column "value" (+ optional "previous").',
    ),
  metric: z
    .string()
    .min(1)
    .optional()
    .describe('Governed metric id to plot (mutually exclusive with sql and metrics)'),
  metrics: z
    .array(z.string().min(1))
    .min(2, 'metrics needs at least 2 metric ids; use metric for a single metric')
    .max(MAX_WIDGET_METRICS, `metrics accepts at most ${MAX_WIDGET_METRICS} metric ids`)
    .optional()
    .describe(
      `2 to ${MAX_WIDGET_METRICS} governed metric ids plotted side by side (mutually exclusive with sql and metric)`,
    ),
  period: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Metric widgets: pin this widget to a period (e.g. "last_month", "year_to_date", "all_time", or "YYYY-MM-DD..YYYY-MM-DD") even when the dashboard has a date filter (unless filterMap explicitly maps a date filter)',
    ),
  grain: widgetGrainShape
    .optional()
    .describe(
      'Metric widgets: override defaultGrain (or null for categorical breakdown without time buckets)',
    ),
  // AI SDK: its OpenAI provider removes the propertyNames that a z.record's JSON Schema carries, with a warning on each request.
  filterMap: z
    .object({})
    .catchall(z.string().min(1))
    .optional()
    .describe(
      'Metric widgets: explicit mapping of dashboard filter id -> declared model dimension key or time column (use a SQL widget for non-dimension filters)',
    ),
  rows: z
    .string()
    .optional()
    .describe(
      'Ungrouped DuckDB SELECT read by sql as relation rows; must select every grouped column (x, series, grain, breakdowns) as-is with the same name',
    ),
  x: z.string().optional(),
  y: z.union([z.string(), z.array(z.string())]).optional(),
  series: z
    .string()
    .optional()
    .describe('Long-format split column: one series per distinct value, or period offset on a cohort'),
  breakdowns: z
    .array(z.object({ column: z.string(), label: z.string().optional() }))
    .optional()
    .describe(
      'SQL widgets: plain rows column names (<=12); requires {{breakdown}} in sql and series naming its output column. Metric widgets: optional subset of model dimensions (omit to inherit all; omit on KPIs, pies, and grain: null charts)',
    ),
  breakdown: z
    .string()
    .optional()
    .describe(
      'SQL widgets: default breakdown column from breakdowns. Metric widgets: dimension key to split a time series by, or the category axis with grain: null (or on a pie); no breakdowns list needed',
    ),
  size: z
    .string()
    .optional()
    .describe('Numeric column: bubble size on scatter charts, or starting cohort size on cohort matrices'),
  label: z
    .string()
    .optional()
    .describe('Scatter charts: item name column shown in tooltips and beside points when labels is true'),
  format: format.optional(),
  ...numberStyle,
  width: blockWidth
    .optional()
    .describe(
      'Share of a row; narrower blocks in a row share it. Default by type: kpi quarter, charts and funnels half, pie third, table, pivot and cohort full',
    ),
  height: z
    .enum(['short', 'medium', 'tall'])
    .optional()
    .describe(
      'Default by type: kpi short, charts and funnels medium, table, pivot and cohort tall. Avoid short on table/pivot/cohort (clips body to ~1 row).',
    ),
  clock: z.enum(['hour', 'day']).optional(),
  stacked: z.union([z.boolean(), z.literal('percent')]).optional(),
  orientation: z.enum(['vertical', 'horizontal']).optional(),
  curve: z.enum(['linear', 'smooth', 'step']).optional(),
  labels: z.boolean().optional(),
  legend: z.enum(['bottom', 'top', 'right', 'none']).optional(),
  missing: z.enum(['gap', 'connect', 'zero']).optional(),
  donut: z.boolean().optional(),
  referenceLines: z
    .array(
      z.union([
        z
          .object({
            value: z.number(),
            to: z.number().optional(),
            label: z.string().optional(),
          })
          .strict(),
        z
          .object({
            x: z.union([z.string(), z.number()]),
            label: z.string().optional(),
          })
          .strict(),
      ]),
    )
    .optional(),
  xAxis: z.object({ label: z.string().optional() }).optional(),
  yAxis: z
    .object({
      min: z.number().optional(),
      max: z.number().optional(),
      label: z.string().optional(),
      rightLabel: z.string().optional(),
    })
    .optional(),
  // AI SDK: its OpenAI provider removes the propertyNames that a z.record's JSON Schema carries, with a warning on each request.
  columns: z
    .object({})
    .catchall(
      z.object({
        label: z.string().optional(),
        format: format.optional(),
        ...numberStyle,
        color: z.string().optional(),
        mark: z
          .enum(['bar', 'line'])
          .optional()
          .describe('bar and line charts without series: draw this y column as the other mark'),
        axis: z
          .literal('right')
          .optional()
          .describe('bar and line charts without series: this y column on a right axis with its own scale'),
        dashed: z.boolean().optional(),
        style: z
          .enum(['heat', 'bar', 'sparkline'])
          .optional()
          .describe('tables: heat or bar on numeric columns, or sparkline on numeric array columns'),
        total: z
          .enum(['sum', 'avg', 'min', 'max', 'count', 'none'])
          .optional()
          .describe('tables, numeric columns: totals-row aggregate (default sum; percent defaults to none)'),
        rules: z
          .array(
            z.object({
              below: z.number().optional(),
              above: z.number().optional(),
              tone: z.enum(['good', 'bad', 'warning']),
            }),
          )
          .optional()
          .describe('tables, numeric columns: color a cell by its value; the first rule that matches wins'),
      }),
    )
    .optional(),
  palette: z
    .enum(WIDGET_PALETTES)
    .optional()
    .describe(
      'The color set: default, sunset, neon (distinct hues) or ocean, forest, mono (tonal); default unset',
    ),
  lowerIsBetter: z.boolean().optional(),
  goal: z
    .number()
    .positive()
    .optional()
    .describe('KPIs: the value to reach, drawn as a progress bar; a goal column in the result wins'),
  limit: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('bar and pie without series: keep the N rows with the largest y and sum the rest into "Other"'),
  totals: z
    .boolean()
    .optional()
    .describe(
      'Pivots: a total column and row, default true. Cohorts: an Average summary row, default true. Tables: a totals row over the numeric columns, default false',
    ),
  visible: z
    .array(z.string())
    .optional()
    .describe('Tables: the columns to show, in this order; the others are hidden'),
  sort: z
    .object({ column: z.string(), direction: z.enum(['asc', 'desc']) })
    .optional()
    .describe('Tables: the order rows start in; viewers can re-sort by clicking a header'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe('Tables: rows per page, with a pager; unset pages by 50'),
  heat: z
    .boolean()
    .optional()
    .describe('Pivots and cohorts: color the cells on a scale (pivots default false; cohorts default true)'),
  total: z.boolean().optional().describe('Waterfalls: a total bar after the last step; default true'),
  ignoresFilters: z
    .union([z.boolean(), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe('true or filter ids to pin to defaults'),
  completePeriodsOnly: z
    .boolean()
    .optional()
    .describe(
      'Drop the bucket that contains now; needs a time grain (grain on a metric widget, or {{grain: column}} in SQL)',
    ),
})

const METRIC_TYPE_SET = new Set<string>(METRIC_WIDGET_TYPES)
const MULTI_METRIC_TYPE_SET = new Set<string>(MULTI_METRIC_WIDGET_TYPES)

function checkMetricWidgetShape(widget: z.infer<typeof widgetFieldsSchema>, ctx: z.RefinementCtx): void {
  if (!METRIC_TYPE_SET.has(widget.type)) {
    ctx.addIssue({
      code: 'custom',
      path: ['type'],
      message: `Widget type "${widget.type}" does not support governed metrics; use sql, or choose one of: ${METRIC_WIDGET_TYPES.join(', ')}`,
    })
  }
  if (widget.metrics !== undefined && !MULTI_METRIC_TYPE_SET.has(widget.type)) {
    ctx.addIssue({
      code: 'custom',
      path: ['type'],
      message: `Widget type "${widget.type}" supports a single metric only; use metric instead of metrics, or choose one of: ${MULTI_METRIC_WIDGET_TYPES.join(', ')}`,
    })
  }
  if (widget.metrics !== undefined && new Set(widget.metrics).size !== widget.metrics.length) {
    ctx.addIssue({
      code: 'custom',
      path: ['metrics'],
      message: 'metrics lists the same metric id more than once; name each metric once',
    })
  }
  if (widget.rows !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['rows'],
      message: 'Metric widgets derive rows from the metric definition; remove rows or switch to a sql widget',
    })
  }
}

function checkWidgetSourceShape(widget: z.infer<typeof widgetFieldsSchema>, ctx: z.RefinementCtx): void {
  const hasSql = widget.sql !== undefined
  const sources = [hasSql, widget.metric !== undefined, widget.metrics !== undefined].filter(Boolean).length
  if (sources === 0) {
    ctx.addIssue({
      code: 'custom',
      message: 'A widget needs exactly one of sql, metric, or metrics',
    })
    return
  }
  if (sources > 1) {
    ctx.addIssue({
      code: 'custom',
      message: 'sql, metric, and metrics are mutually exclusive; choose only one',
    })
    return
  }
  if (hasSql) {
    if (widget.title === undefined) {
      ctx.addIssue({ code: 'custom', path: ['title'], message: 'A SQL widget needs a title' })
    }
    return
  }
  checkMetricWidgetShape(widget, ctx)
}

const widgetSchema = widgetFieldsSchema.superRefine(checkWidgetSourceShape)

export const dashboardShape = z.object({
  id: z.string().describe('lowercase snake_case'),
  title: z.string().describe('One line'),
  description: z
    .string()
    .optional()
    .describe(
      `A sentence or two under the title on what the dashboard is for; at most ${MAX_DESCRIPTION} characters`,
    ),
  currency: z.string().optional().describe('ISO currency code for currency-formatted values, e.g. USD'),
  syncColors: z
    .boolean()
    .optional()
    .describe('Keep series and slice colors consistent across charts on the dashboard'),
  seriesColors: z
    .object({})
    .catchall(z.string())
    .optional()
    .describe('Pinned dashboard-wide colors by series or slice key (chart-1..chart-5 or CSS color)'),
  filters: z
    .array(filterShape)
    .optional()
    .describe('Dashboard filters referenced in widget SQL as {{id}} placeholders'),
  blocks: z
    .array(z.discriminatedUnion('type', [textBlockSchema, widgetSchema]))
    .describe('The document, top to bottom: widgets and text blocks'),
})

export const blockShape = z.discriminatedUnion('type', [textBlockSchema, widgetSchema])

const blockChangeGrain = z
  .enum(['day', 'week', 'month', 'quarter', 'year', 'auto', 'inherit'])
  .nullable()
  .optional()
  .describe(
    'Metric widgets: override defaultGrain (null for categorical breakdown without time buckets; "inherit" to clear back to default)',
  )

export const blockChanges = z.object(
  Object.fromEntries(
    Object.entries({
      ...widgetFieldsSchema.omit({ id: true }).shape,
      markdown: textBlockSchema.shape.markdown,
    }).map(([field, schema]) => [field, field === 'grain' ? blockChangeGrain : schema.nullable().optional()]),
  ),
)
