import type { BlockDef, DashboardDef, TextBlockDef, WidgetDef } from '../shared/types.ts'

export const isWidget = (block: BlockDef): block is WidgetDef => block.type !== 'text'

export const isText = (block: BlockDef): block is TextBlockDef => block.type === 'text'

export const queryBlocks = (dashboard: DashboardDef) => dashboard.blocks.filter(isWidget)

export function replaceTextBlock(blockId: string, markdown: string, blocks: BlockDef[]): BlockDef[] {
  const block = blocks.find((candidate) => candidate.id === blockId)
  if (!block) throw new Error(`Unknown block "${blockId}"`)
  if (isWidget(block)) throw new Error(`"${blockId}" is a widget; ask the agent to change widgets`)
  if (markdown.trim() === '') throw new Error('markdown must be a non-empty string')
  return blocks.map((candidate) => (candidate === block ? { ...block, markdown } : candidate))
}
