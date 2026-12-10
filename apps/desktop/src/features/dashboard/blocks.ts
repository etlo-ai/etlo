import { titleLineOf, withLiveValuesAs } from '@etlo/live-value'
import { liveValueText, type LiveValueDashboard } from '~/features/dashboard/text/live-value'
import type { BlockDef, BlockHeight, BlockLayout, BlockWidth, DashboardFilter, WidgetDef } from '~/lib/engine'

const WIDTHS_NARROW_TO_WIDE = [
  'quarter',
  'third',
  'half',
  'two_thirds',
  'full',
] as const satisfies readonly BlockWidth[]
const HEIGHTS_SHORT_TO_TALL = ['short', 'medium', 'tall'] as const satisfies readonly BlockHeight[]

export function toBlockLayout(blocks: BlockDef[]): BlockLayout[] {
  return blocks.map((block) => {
    const width = block.width ?? 'full'
    if (!isWidget(block)) return { id: block.id, width }
    return { id: block.id, width, height: block.height ?? 'medium' }
  })
}

export const NARROW_WIDTH = 640

export const SPAN: Record<BlockWidth, number> = { full: 12, two_thirds: 8, half: 6, third: 4, quarter: 3 }
export const HEIGHT_PX: Record<BlockHeight, number> = { short: 152, medium: 320, tall: 432 }

export const WIDTH_LABEL: Record<BlockWidth, string> = {
  quarter: '1/4',
  third: '1/3',
  half: '1/2',
  two_thirds: '2/3',
  full: 'Full',
}
export const HEIGHT_LABEL: Record<BlockHeight, string> = { short: 'Short', medium: 'Medium', tall: 'Tall' }

export const isWidget = (block: BlockDef): block is WidgetDef => block.type !== 'text'

export function narrowWidth(width: BlockWidth): BlockWidth {
  if (width === 'quarter' || width === 'third') return 'half'
  if (width === 'two_thirds') return 'full'
  return width
}

export function sameLayout(a: BlockLayout[], b: BlockLayout[]) {
  if (a.length !== b.length) return false
  return a.every((item, index) => {
    const other = b[index]
    return other?.id === item.id && other.width === item.width && other.height === item.height
  })
}

function stepWidth(width: BlockWidth, direction: 1 | -1): BlockWidth | null {
  return WIDTHS_NARROW_TO_WIDE[WIDTHS_NARROW_TO_WIDE.indexOf(width) + direction] ?? null
}

function stepHeight(height: BlockHeight, direction: 1 | -1): BlockHeight | null {
  return HEIGHTS_SHORT_TO_TALL[HEIGHTS_SHORT_TO_TALL.indexOf(height) + direction] ?? null
}

export interface GridMetrics {
  columnPx: number
  gapPx: number
}

const widthPx = (width: BlockWidth, grid: GridMetrics) =>
  SPAN[width] * grid.columnPx + (SPAN[width] - 1) * grid.gapPx

function nearest<T>(options: readonly [T, ...T[]], pixelsOf: (option: T) => number, target: number): T {
  let best = options[0]
  for (const option of options) {
    if (Math.abs(pixelsOf(option) - target) < Math.abs(pixelsOf(best) - target)) best = option
  }
  return best
}

export const nearestWidth = (pixels: number, grid: GridMetrics): BlockWidth =>
  nearest(WIDTHS_NARROW_TO_WIDE, (width) => widthPx(width, grid), pixels)

export const nearestHeight = (pixels: number): BlockHeight =>
  nearest(HEIGHTS_SHORT_TO_TALL, (height) => HEIGHT_PX[height], pixels)

export function resized(layout: BlockLayout[], id: string, size: Partial<Omit<BlockLayout, 'id'>>) {
  const index = layout.findIndex((item) => item.id === id)
  const item = layout[index]
  if (!item) return layout
  const next = { ...item, ...size }
  if (next.width === item.width && next.height === item.height) return layout
  return layout.with(index, next)
}

export function resizeByKey(item: BlockLayout, key: string): Partial<Omit<BlockLayout, 'id'>> | null {
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const width = stepWidth(item.width, key === 'ArrowRight' ? 1 : -1)
    return width ? { width } : null
  }
  if ((key === 'ArrowUp' || key === 'ArrowDown') && item.height) {
    const height = stepHeight(item.height, key === 'ArrowUp' ? 1 : -1)
    return height ? { height } : null
  }
  return null
}

export interface IgnoredFiltersBadge {
  label: string
  tooltip: string
}

export function ignoredFiltersBadge(
  widget: Pick<WidgetDef, 'ignoresFilters'>,
  filters: readonly DashboardFilter[],
): IgnoredFiltersBadge | null {
  if (filters.length === 0) return null
  if (widget.ignoresFilters === true) {
    return {
      label: 'unfiltered',
      tooltip: 'This widget ignores the dashboard filters and shows every filter at its default.',
    }
  }
  if (!Array.isArray(widget.ignoresFilters) || widget.ignoresFilters.length === 0) return null
  const matched = widget.ignoresFilters
    .map((id) => filters.find((filter) => filter.id === id))
    .filter((filter): filter is DashboardFilter => filter !== undefined)
  if (matched.length === 0) return null
  const [only] = matched
  if (matched.length === 1 && only !== undefined) {
    return {
      label: `Fixed ${only.label}`,
      tooltip: `This widget keeps ${only.label} fixed at its default.`,
    }
  }
  const names = matched.map((filter) => filter.label).join(', ')
  return {
    label: `Fixed ${matched.length} filters`,
    tooltip: `This widget keeps ${names} fixed at their defaults.`,
  }
}

const TITLE_LENGTH = 60
const ESCAPED_BRACE = /\\\{/g

function withLiveValuesShown(text: string, dashboard: LiveValueDashboard) {
  return withLiveValuesAs(text, {
    live: (live) => liveValueText(live.source, dashboard),
    prose: (prose) => prose.replace(ESCAPED_BRACE, '{'),
  })
}

export function blockTitleAsWritten(block: BlockDef) {
  if (isWidget(block)) return block.title
  return titleLineOf(block.markdown).slice(0, TITLE_LENGTH)
}

export function blockTitle(block: BlockDef, dashboard: LiveValueDashboard) {
  if (isWidget(block)) return block.title
  return withLiveValuesShown(titleLineOf(block.markdown), dashboard).slice(0, TITLE_LENGTH)
}
