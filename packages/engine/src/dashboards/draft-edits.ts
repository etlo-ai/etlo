import { titleLineOf } from '@etlo/live-value'
import { pruneIgnoredFilter } from '../shared/ignores-filters.ts'
import {
  isMetricWidget,
  type BlockDef,
  type DashboardDef,
  type DashboardFilter,
  type WidgetDef,
} from '../shared/types.ts'
import { titleProblem } from './dashboards.ts'
import { isWidget } from './layout.ts'

export type DraftEdit =
  | { kind: 'add'; block: BlockDef; before?: string }
  | { kind: 'update'; id: string; set: Record<string, unknown> }
  | { kind: 'move'; id: string; before?: string }
  | { kind: 'remove'; id: string }
  | { kind: 'filter'; filter: DashboardFilter; before?: string }
  | { kind: 'removeFilter'; id: string }
  | {
      kind: 'settings'
      title?: string
      description?: string
      currency?: string
      syncColors?: boolean
      seriesColors?: Record<string, string> | null
    }

export interface AppliedEdit {
  definition: DashboardDef
  changed: string[]
  written: string[]
  filters: string[]
  run: string[] | 'all'
  title: string
}

export function applyDraftEdit(definition: DashboardDef, edit: DraftEdit): AppliedEdit {
  const { blocks } = definition
  switch (edit.kind) {
    case 'add': {
      if (blocks.some((block) => block.id === edit.block.id)) {
        throw new Error(
          `The draft already has a block "${edit.block.id}"; give the new block an id of its own`,
        )
      }
      const at = edit.before === undefined ? blocks.length : indexOf(definition, edit.before)
      const next = [...blocks.slice(0, at), edit.block, ...blocks.slice(at)]
      return ran({ ...definition, blocks: next }, edit.block, 'written')
    }
    case 'update': {
      const { at, block: previous } = blockEntry(definition, edit.id)
      const block = updatedBlock(previous, edit.set)
      const next = blocks.map((candidate, index) => (index === at ? block : candidate))
      const rewritten = isWidget(block) || (!isWidget(previous) && block.markdown !== previous.markdown)
      return ran({ ...definition, blocks: next }, block, rewritten ? 'written' : 'kept')
    }
    case 'move': {
      const { block } = blockEntry(definition, edit.id)
      if (edit.before !== undefined) indexOf(definition, edit.before)
      const rest = blocks.filter((candidate) => candidate.id !== edit.id)
      const at =
        edit.before === undefined ? rest.length : indexOf({ ...definition, blocks: rest }, edit.before)
      const next = [...rest.slice(0, at), block, ...rest.slice(at)]
      return ran({ ...definition, blocks: next }, block, 'kept')
    }
    case 'remove': {
      const { block } = blockEntry(definition, edit.id)
      const next = blocks.filter((candidate) => candidate.id !== edit.id)
      const title = blockTitle(block)
      return {
        definition: { ...definition, blocks: next },
        changed: [],
        written: [],
        filters: [],
        run: [],
        title,
      }
    }
    case 'filter':
      return filterEdit(definition, edit)
    case 'removeFilter': {
      const filters = definition.filters ?? []
      const { label } = filterOf(definition, edit.id)
      const next = filters.filter((candidate) => candidate.id !== edit.id)
      const nextBlocks = blocks.map((block) => pruneBlockIgnoredFilter(block, edit.id))
      return {
        definition: { ...definition, filters: next, blocks: nextBlocks },
        changed: [],
        written: [],
        filters: [],
        run: 'all',
        title: label,
      }
    }
    case 'settings':
      return settingsEdit(definition, edit)
  }
}

function pruneBlockIgnoredFilter(block: BlockDef, filterId: string): BlockDef {
  if (!isWidget(block) || !Array.isArray(block.ignoresFilters)) return block
  if (!block.ignoresFilters.includes(filterId)) return block
  const pruned = pruneIgnoredFilter(block.ignoresFilters, filterId)
  if (pruned === undefined) {
    const { ignoresFilters: _removed, ...rest } = block
    return rest
  }
  return { ...block, ignoresFilters: pruned }
}

function ran(definition: DashboardDef, block: BlockDef, how: 'written' | 'kept'): AppliedEdit {
  const changed = [block.id]
  const written = how === 'written' && !isWidget(block) ? changed : []
  const run = how === 'written' && isWidget(block) ? changed : []
  return { definition, changed, written, filters: [], run, title: blockTitle(block) }
}

const TITLE_LENGTH = 60

function blockTitle(block: BlockDef) {
  if (isWidget(block)) return block.title
  return titleLineOf(block.markdown).slice(0, TITLE_LENGTH)
}

function indexOf(definition: DashboardDef, id: string) {
  const at = definition.blocks.findIndex((block) => block.id === id)
  if (at >= 0) return at
  const known = definition.blocks.map((block) => block.id).join(', ') || 'none yet'
  throw new Error(`The draft has no block "${id}"; its blocks are ${known}`)
}

function mergeBlockFields(block: BlockDef, set: Record<string, unknown>): BlockDef {
  const merged: Record<string, unknown> = { ...block }
  for (const [field, value] of Object.entries(set)) {
    const clears = field === 'grain' ? value === 'inherit' : value === null
    if (clears) delete merged[field]
    else merged[field] = value
  }
  if (merged.grain === null && !isMetricWidget(merged as Pick<WidgetDef, 'metric' | 'metrics'>)) {
    delete merged.grain
  }
  // oxlint-disable-next-line etlo/no-double-cast -- dynamic field patch validated immediately by parseDashboard
  return merged as unknown as BlockDef
}

function updatedBlock(block: BlockDef, set: Record<string, unknown>): BlockDef {
  if ('id' in set && set.id !== block.id) {
    throw new Error(`A block keeps its id; to give "${block.id}" another, remove it and add it anew`)
  }
  if ('type' in set && set.type !== block.type) {
    if (block.type === 'text') {
      throw new Error(`A text block stays a text block; remove "${block.id}" and add a widget instead`)
    }
    if (set.type === 'text') {
      throw new Error(`A widget stays a widget; remove "${block.id}" and add a text block instead`)
    }
  }
  return mergeBlockFields(block, set)
}

function blockEntry(definition: DashboardDef, id: string) {
  const at = indexOf(definition, id)
  const block = definition.blocks[at]
  if (!block) throw new Error(`The draft has no block "${id}"`)
  return { at, block }
}

function filterOf(definition: DashboardDef, id: string) {
  const filters = definition.filters ?? []
  const filter = filters[filterIndexOf(definition, id)]
  if (!filter) throw new Error(`The draft has no filter "${id}"`)
  return filter
}

function filterIndexOf(definition: DashboardDef, id: string) {
  const filters = definition.filters ?? []
  const at = filters.findIndex((filter) => filter.id === id)
  if (at >= 0) return at
  const known = filters.map((filter) => filter.id).join(', ') || 'none yet'
  throw new Error(`The draft has no filter "${id}"; its filters are ${known}`)
}

function filterEdit(definition: DashboardDef, edit: Extract<DraftEdit, { kind: 'filter' }>): AppliedEdit {
  const { filter, before } = edit
  if (before !== undefined) filterIndexOf(definition, before)
  const filters = definition.filters ?? []
  const at = filters.findIndex((candidate) => candidate.id === filter.id)
  let next = filters.map((candidate, index) => (index === at ? filter : candidate))
  if (at < 0 || before !== undefined) {
    const rest = filters.filter((candidate) => candidate.id !== filter.id)
    const to = before === undefined ? rest.length : rest.findIndex((candidate) => candidate.id === before)
    next = rest.toSpliced(to, 0, filter)
  }
  const title = filter.label
  return {
    definition: { ...definition, filters: next },
    changed: [],
    written: [],
    filters: [filter.id],
    run: 'all',
    title,
  }
}

function applyColorSettings(next: DashboardDef, edit: Extract<DraftEdit, { kind: 'settings' }>) {
  if (edit.syncColors === false) delete next.syncColors
  else if (edit.syncColors === true) next.syncColors = true
  if (edit.seriesColors === null) {
    delete next.seriesColors
    return
  }
  if (edit.seriesColors === undefined) return
  if (Object.keys(edit.seriesColors).length === 0) delete next.seriesColors
  else next.seriesColors = edit.seriesColors
}

function settingsEdit(definition: DashboardDef, edit: Extract<DraftEdit, { kind: 'settings' }>): AppliedEdit {
  const next = { ...definition }
  if (edit.title !== undefined) next.title = checkedTitle(edit.title)
  if (edit.description === '') delete next.description
  else if (edit.description !== undefined) next.description = edit.description
  if (edit.currency !== undefined) next.currency = edit.currency
  applyColorSettings(next, edit)
  return { definition: next, changed: [], written: [], filters: [], run: [], title: next.title }
}

function checkedTitle(title: string) {
  const problem = titleProblem(title)
  if (problem !== null) throw new Error(problem)
  return title.trim()
}

export function applyDashboardEdits(
  current: DashboardDef,
  id: string,
  edits: readonly DraftEdit[],
): DashboardDef {
  let next = current
  for (const edit of edits) {
    try {
      next = applyDraftEdit(next, edit).definition
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(message.replace(/^The draft\b/, `Dashboard "${id}"`), { cause: error })
    }
  }
  return next
}
