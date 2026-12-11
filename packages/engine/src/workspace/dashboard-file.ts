import {
  isMetricWidget,
  type BlockDef,
  type BlockHeight,
  type BlockWidth,
  type DashboardDef,
  type TextBlockDef,
  type WidgetDef,
  type WidgetType,
} from '../shared/types.ts'
import { dashboardShape } from './dashboard-shape.ts'

const BLOCK_WIDTHS: readonly BlockWidth[] = ['full', 'two_thirds', 'half', 'third', 'quarter']
const BLOCK_HEIGHTS: readonly BlockHeight[] = ['short', 'medium', 'tall']

const DEFAULT_SIZE: Record<WidgetType, { width: BlockWidth; height: BlockHeight }> = {
  kpi: { width: 'quarter', height: 'short' },
  bar: { width: 'half', height: 'medium' },
  line: { width: 'half', height: 'medium' },
  area: { width: 'half', height: 'medium' },
  pie: { width: 'third', height: 'medium' },
  table: { width: 'full', height: 'tall' },
  pivot: { width: 'full', height: 'tall' },
  funnel: { width: 'half', height: 'medium' },
  waterfall: { width: 'half', height: 'medium' },
  scatter: { width: 'half', height: 'medium' },
  cohort: { width: 'full', height: 'tall' },
}

export type BlockInput = TextBlockDef | (Omit<WidgetDef, 'title'> & { title?: string })

export interface DashboardFile extends Omit<DashboardDef, 'blocks'> {
  blocks?: BlockInput[]
}

export interface UnreadableDashboard {
  id: string
  problem: string
}

export type DashboardFileRead = { dashboard: DashboardDef } | { wrong: string }

const dashboardFileShape = dashboardShape.partial({ blocks: true })

function fieldPath(path: PropertyKey[]) {
  let text = ''
  for (const key of path) {
    if (typeof key === 'number') text += `[${key}]`
    else text += text === '' ? String(key) : `.${String(key)}`
  }
  return text
}

export function readDashboardFile(text: string): DashboardFileRead {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return { wrong: 'it is not valid JSON' }
  }
  const shaped = dashboardFileShape.safeParse(value)
  if (!shaped.success) {
    const issues = shaped.error.issues.map((issue) => {
      const field = fieldPath(issue.path)
      return field === '' ? issue.message : `${field}: ${issue.message}`
    })
    return { wrong: issues.join('; ') }
  }
  return { dashboard: normalizeBlocks(value as typeof shaped.data) }
}

export function normalizeBlocks(file: DashboardFile): DashboardDef {
  const { blocks = [], ...rest } = file
  return { ...rest, blocks: blocks.map(normalizeBlock) }
}

const isWidth = (value: unknown): value is BlockWidth => BLOCK_WIDTHS.includes(value as BlockWidth)
const isHeight = (value: unknown): value is BlockHeight => BLOCK_HEIGHTS.includes(value as BlockHeight)

const defaultSize = (type: WidgetType) => DEFAULT_SIZE[type] ?? DEFAULT_SIZE.bar

const SQL_COMMENTS_AND_STRINGS_RE = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g
const HOUR_CLOCK_SQL_RE =
  /\b(?:now|current_timestamp|localtimestamp|get_current_timestamp|transaction_timestamp)\s*(?:\(\s*\))?/i
const DAY_CLOCK_SQL_RE = /\b(?:current_date|today\s*\(\s*\))/i
const RELATIVE_DATE_LITERAL_RE = /\b(?:date|timestamp)\s+'(?:today|yesterday|tomorrow)'/i

function stripSqlCommentsAndLiterals(sql: string) {
  return sql.replace(SQL_COMMENTS_AND_STRINGS_RE, (match) => (match.startsWith("'") ? "''" : ' '))
}

export function inferSqlClock(sql: string): WidgetDef['clock'] {
  if (sql.trim() === '') return undefined
  const stripped = stripSqlCommentsAndLiterals(sql)
  if (HOUR_CLOCK_SQL_RE.test(stripped)) return 'hour'
  if (DAY_CLOCK_SQL_RE.test(stripped)) return 'day'
  const withoutComments = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ')
  if (RELATIVE_DATE_LITERAL_RE.test(withoutComments)) return 'day'
  return undefined
}

function inferWidgetClock(
  widget: Pick<WidgetDef, 'clock' | 'completePeriodsOnly' | 'rows' | 'sql'>,
): WidgetDef['clock'] {
  if (widget.clock !== undefined || widget.completePeriodsOnly === true) return widget.clock
  return inferSqlClock(`${widget.rows ?? ''}\n${widget.sql ?? ''}`)
}

export function withInferredBlockClock(block: BlockDef): BlockDef {
  if (block.type === 'text') return block
  const clock = inferWidgetClock(block)
  return clock === undefined || clock === block.clock ? block : { ...block, clock }
}

function nonRedundantFilterMapIds(widget: WidgetDef, filters: DashboardDef['filters']): Set<string> {
  const all = filters ?? []
  const dateIds = all.filter((filter) => filter.type === 'date_range').map((filter) => filter.id)
  const grainIds = all.filter((filter) => filter.type === 'grain').map((filter) => filter.id)
  return new Set<string>([
    ...(widget.period !== undefined || dateIds.length > 1 ? dateIds : []),
    ...(widget.grain !== undefined || grainIds.length > 1 ? grainIds : []),
  ])
}

export function stripRedundantBlockFilterMap(block: BlockDef, filters: DashboardDef['filters']): BlockDef {
  if (block.type === 'text' || !isMetricWidget(block) || !block.filterMap) return block
  const keep = nonRedundantFilterMapIds(block, filters)
  const entries = Object.entries(block.filterMap)
  const kept = entries.filter(([key, value]) => key !== value || keep.has(value))
  if (kept.length === entries.length) return block
  if (kept.length === 0) {
    const { filterMap: _removed, ...rest } = block
    return rest
  }
  return { ...block, filterMap: Object.fromEntries(kept) }
}

export function withNormalizedSavedBlocks(dashboard: DashboardDef): DashboardDef {
  return {
    ...dashboard,
    blocks: dashboard.blocks.map((block) =>
      stripRedundantBlockFilterMap(withInferredBlockClock(block), dashboard.filters),
    ),
  }
}

function normalizeBlock(block: BlockInput): BlockDef {
  if (block.type === 'text') return normalizeTextBlock(block)
  const { width, height, ...widget } = block
  const fallback = defaultSize(widget.type)
  return {
    ...(widget.title === undefined ? { title: '' } : {}),
    ...widget,
    title: widget.title ?? '',
    width: isWidth(width) ? width : fallback.width,
    height: isHeight(height) ? height : fallback.height,
  }
}

function normalizeTextBlock(block: TextBlockDef): TextBlockDef {
  const { id, markdown, width } = block
  return { id, type: 'text', markdown, width: isWidth(width) ? width : 'full' }
}
