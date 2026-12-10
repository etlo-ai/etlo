import type {
  BlockDef,
  BlockLayout,
  BlockWidth,
  DashboardDef,
  DashboardFilter,
  TextBlockDef,
  WidgetDef,
} from '~/lib/engine'

const MAX_STEPS = 100

export interface DraftStack {
  readonly current: DashboardDef
  readonly past: readonly DashboardDef[]
  readonly future: readonly DashboardDef[]
  readonly merge?: string
  readonly agent?: AgentMark
}

export interface AgentMark {
  readonly turnId: string
  readonly blocks: readonly string[]
  readonly filters: readonly string[]
}

export interface ApplyOptions {
  merge?: string
}

export function startDraft(definition: DashboardDef): DraftStack {
  return { current: definition, past: [], future: [] }
}

export function applyDraft(stack: DraftStack, next: DashboardDef, options: ApplyOptions = {}): DraftStack {
  const folds = options.merge !== undefined && options.merge === stack.merge && stack.past.length > 0
  const past = folds ? stack.past : [...stack.past, stack.current].slice(-MAX_STEPS)
  return { current: next, past, future: [], merge: options.merge }
}

export function undoDraft(stack: DraftStack): DraftStack {
  const previous = stack.past.at(-1)
  if (!previous) return stack
  return { current: previous, past: stack.past.slice(0, -1), future: [stack.current, ...stack.future] }
}

export function redoDraft(stack: DraftStack): DraftStack {
  const [next, ...rest] = stack.future
  if (!next) return stack
  return { current: next, past: [...stack.past, stack.current], future: rest }
}

export function applyAgentDraft(stack: DraftStack, next: DashboardDef, mark: AgentMark): DraftStack {
  const applied = applyDraft(stack, next, { merge: `agent:${mark.turnId}` })
  const before = stack.agent?.turnId === mark.turnId ? stack.agent : undefined
  if (!before) return { ...applied, agent: mark }
  const blocks = [...new Set([...before.blocks, ...mark.blocks])]
  const filters = [...new Set([...before.filters, ...mark.filters])]
  return { ...applied, agent: { turnId: mark.turnId, blocks, filters } }
}

export function keepAgent(stack: DraftStack): DraftStack {
  if (!stack.agent) return stack
  return { current: stack.current, past: stack.past, future: stack.future }
}

export function undoAgent(stack: DraftStack): DraftStack {
  return stack.agent ? undoDraft(stack) : stack
}

export function storedStack(stack: DraftStack) {
  const { current, past, future, agent } = stack
  return JSON.stringify({ current, past, future, agent })
}

export function restoredStack(stored: string | null, current: DashboardDef): DraftStack | undefined {
  if (!stored) return undefined
  let parsed: Partial<DraftStack>
  try {
    parsed = JSON.parse(stored) as Partial<DraftStack>
  } catch {
    return undefined
  }
  const { past, future, agent } = parsed
  if (!Array.isArray(past) || !Array.isArray(future)) return undefined
  if (JSON.stringify(parsed.current) !== JSON.stringify(current)) return undefined
  return { current, past, future, ...(agent ? { agent } : {}) }
}

export function blockBroughtBack(from: DashboardDef, to: DashboardDef): string | undefined {
  const before = new Map(from.blocks.map((block) => [block.id, block]))
  const returned = to.blocks.find((block) => !before.has(block.id))
  if (returned) return returned.id
  const changed = to.blocks.find((block) => JSON.stringify(block) !== JSON.stringify(before.get(block.id)))
  return changed?.id
}

export const canUndo = (stack: DraftStack) => stack.past.length > 0
export const canRedo = (stack: DraftStack) => stack.future.length > 0

export function withWidget(definition: DashboardDef, id: string, patch: Partial<WidgetDef>): DashboardDef {
  const blocks = definition.blocks.map((block) => {
    if (block.id !== id || block.type === 'text') return block
    const next = { ...block, ...patch }
    if (next.description?.trim() === '') delete next.description
    return next
  })
  return { ...definition, blocks }
}

export function withWidth(definition: DashboardDef, id: string, width: BlockWidth): DashboardDef {
  const blocks = definition.blocks.map((block) => (block.id === id ? { ...block, width } : block))
  return { ...definition, blocks }
}

export type DashboardFields = Partial<
  Pick<DashboardDef, 'title' | 'description' | 'currency' | 'syncColors' | 'seriesColors'>
>

export function withDashboard(definition: DashboardDef, patch: DashboardFields): DashboardDef {
  const next = { ...definition, ...patch }
  if (next.description?.trim() === '') delete next.description
  if (next.currency === undefined || next.currency.trim() === '') delete next.currency
  if (!next.syncColors) delete next.syncColors
  if (!next.seriesColors || Object.keys(next.seriesColors).length === 0) delete next.seriesColors
  return next
}

export function withFilter(
  definition: DashboardDef,
  id: string,
  patch: Partial<DashboardFilter>,
): DashboardDef {
  const filters = definition.filters?.map((filter) =>
    filter.id === id ? withoutUnset({ ...filter, ...patch }) : filter,
  )
  return { ...definition, filters }
}

export function withFilterMoved(definition: DashboardDef, id: string, by: -1 | 1): DashboardDef {
  const filters = [...(definition.filters ?? [])]
  const from = filters.findIndex((filter) => filter.id === id)
  const to = from + by
  if (from < 0 || to < 0 || to >= filters.length) return definition
  const [moved] = filters.splice(from, 1)
  if (moved) filters.splice(to, 0, moved)
  return { ...definition, filters }
}

function pruneBlockIgnoredFilter(block: BlockDef, filterId: string): BlockDef {
  if (block.type === 'text' || !Array.isArray(block.ignoresFilters)) return block
  if (!block.ignoresFilters.includes(filterId)) return block
  const next = block.ignoresFilters.filter((ignoredId) => ignoredId !== filterId)
  if (next.length === 0) {
    const { ignoresFilters: _removed, ...rest } = block
    return rest
  }
  return { ...block, ignoresFilters: next }
}

export function withoutFilter(definition: DashboardDef, id: string): DashboardDef {
  let changed = false
  const blocks = definition.blocks.map((block) => {
    const next = pruneBlockIgnoredFilter(block, id)
    if (next !== block) changed = true
    return next
  })
  return {
    ...definition,
    filters: definition.filters?.filter((filter) => filter.id !== id),
    blocks: changed ? blocks : definition.blocks,
  }
}

function withoutUnset<T extends object>(object: T): T {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as T
}

export function withLayout(definition: DashboardDef, layout: readonly BlockLayout[]): DashboardDef {
  const byId = new Map(definition.blocks.map((block) => [block.id, block]))
  const listed: BlockDef[] = []
  for (const { id, width, height } of layout) {
    const block = byId.get(id)
    if (!block) continue
    byId.delete(id)
    if (block.type === 'text' || height === undefined) listed.push({ ...block, width })
    else listed.push({ ...block, width, height })
  }
  return { ...definition, blocks: [...listed, ...byId.values()] }
}

export function withText(definition: DashboardDef, id: string, markdown: string): DashboardDef {
  const blocks = definition.blocks.map((block) =>
    block.id === id && block.type === 'text' ? { ...block, markdown } : block,
  )
  return { ...definition, blocks }
}

export interface BlockChange {
  definition: DashboardDef
  selected: string | undefined
}

export function withBlockAdded(definition: DashboardDef, block: BlockDef, after?: string): DashboardDef {
  const index = definition.blocks.findIndex((each) => each.id === after)
  const at = index === -1 ? definition.blocks.length : index + 1
  return { ...definition, blocks: definition.blocks.toSpliced(at, 0, block) }
}

export function withBlockDuplicated(definition: DashboardDef, id: string): BlockChange {
  const block = definition.blocks.find((each) => each.id === id)
  if (!block) return { definition, selected: undefined }
  const copyId = freeBlockId(definition, copyBase(definition, id))
  const copy: BlockDef =
    block.type === 'text'
      ? { ...block, id: copyId }
      : { ...block, id: copyId, title: `${block.title} (copy)` }
  return { definition: withBlockAdded(definition, copy, id), selected: copyId }
}

export function withoutBlock(definition: DashboardDef, id: string): BlockChange {
  const index = definition.blocks.findIndex((block) => block.id === id)
  const blocks = definition.blocks.filter((block) => block.id !== id)
  const neighbour = blocks[index] ?? blocks.at(-1)
  return { definition: { ...definition, blocks }, selected: neighbour?.id }
}

export type TextKind = 'heading' | 'text' | 'callout' | 'divider'

const TEXT_STARTER: Record<TextKind, string> = {
  heading: '## New section',
  text: 'Write something about these numbers.',
  callout: '> **Note**: write the note here.',
  divider: '---',
}

export function textBlock(definition: DashboardDef, kind: TextKind): TextBlockDef {
  return { id: freeBlockId(definition, kind), type: 'text', markdown: TEXT_STARTER[kind], width: 'full' }
}

function copyBase(definition: DashboardDef, id: string) {
  const original = /^(.+)_\d+$/.exec(id)?.[1]
  return original && definition.blocks.some((block) => block.id === original) ? original : id
}

function freeBlockId(definition: DashboardDef, base: string) {
  const taken = new Set(definition.blocks.map((block) => block.id))
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}_${n}`)) n++
  return `${base}_${n}`
}
