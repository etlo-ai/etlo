import {
  applyAgentDraft,
  applyDraft,
  blockBroughtBack,
  keepAgent,
  redoDraft,
  startDraft,
  undoAgent,
  undoDraft,
  withBlockAdded,
  withBlockDuplicated,
  withDashboard,
  withFilter,
  withLayout,
  withoutBlock,
  withText,
  withWidget,
  type AgentMark,
  type ApplyOptions,
  type BlockChange,
  type DashboardFields,
  type DraftStack,
} from '~/features/dashboard-editor/draft/draft'
import { unresolvedNote } from '~/features/dashboard/widgets/unresolved-note'
import type { DraftChange } from '~/hooks/draft-changes'
import type { Exec } from '~/lib/effect-store'
import type { BlockDef, BlockLayout, client, DashboardDef, DashboardFilter, WidgetDef } from '~/lib/engine'

export type Selection = { kind: 'dashboard' } | { kind: 'block'; id: string } | { kind: 'filter'; id: string }

export type SaveAnswer = Awaited<ReturnType<(typeof client)['drafts']['save']>>

export interface DashboardEditorState {
  stack: DraftStack | null
  sent: boolean
  selection: Selection
  preview: boolean
  leaving: boolean
  startingOver: boolean
}

export const initialDashboardEditor: DashboardEditorState = {
  stack: null,
  sent: false,
  selection: { kind: 'dashboard' },
  preview: false,
  leaving: false,
  startingOver: false,
}

type Edit =
  | { kind: 'definition'; definition: DashboardDef }
  | { kind: 'widget'; id: string; patch: Partial<WidgetDef> }
  | { kind: 'filter'; id: string; patch: Partial<DashboardFilter> }
  | { kind: 'dashboard'; patch: DashboardFields }
  | { kind: 'layout'; layout: BlockLayout[] }
  | { kind: 'text'; id: string; markdown: string }

export type StackChange =
  | { type: 'edited'; edit: Edit; options?: ApplyOptions }
  | { type: 'block-added'; block: BlockDef }
  | { type: 'block-duplicated'; id: string }
  | { type: 'block-removed'; id: string }
  | { type: 'undo-pressed' }
  | { type: 'redo-pressed' }
  | { type: 'agent-change-kept' }
  | { type: 'agent-change-undone' }

export type DashboardEditorEvent =
  | (StackChange & { base: DraftStack | null })
  | { type: 'draft-change-heard'; change: DraftChange }
  | { type: 'agent-change-arrived'; before: DashboardDef; dashboard: DashboardDef; mark: AgentMark }
  | { type: 'selected'; selection: Selection }
  | { type: 'preview-switched'; on: boolean }
  | { type: 'done-pressed' }
  | { type: 'discard-pressed' }
  | { type: 'save-answered'; answer: SaveAnswer | null }
  | { type: 'draft-discarded' }
  | { type: 'start-over-pressed' }
  | { type: 'started-over' }
  | { type: 'start-over-failed' }
  | { type: 'editing-stopped' }

export type DashboardEditorEffect =
  | { type: 'watch-editor' }
  | { type: 'fetch-agent-change'; change: DraftChange }
  | { type: 'send-draft'; definition: DashboardDef }
  | { type: 'keep-stack'; stack: DraftStack }
  | { type: 'clear-filter-value'; filterId: string }
  | { type: 'report-preview'; on: boolean }
  | { type: 'save-draft' }
  | { type: 'discard-draft' }
  | { type: 'start-over' }
  | { type: 'leave' }
  | { type: 'forget-draft-results' }
  | { type: 'report-started-over' }

export function startDashboardEditor(
  exec: Exec<DashboardEditorEffect>,
  opening: { widgetId: string } | null,
): DashboardEditorState {
  exec({ type: 'watch-editor' })
  if (!opening) return initialDashboardEditor
  return { ...initialDashboardEditor, selection: { kind: 'block', id: opening.widgetId } }
}

export const shownStack = (state: DashboardEditorState, base: DraftStack | null) => state.stack ?? base
export const draftHeld = (state: DashboardEditorState, onServer: boolean) => state.sent || onServer
export const selected = (state: DashboardEditorState) => state.selection
export const previewing = (state: DashboardEditorState) => state.preview
export const isStartingOver = (state: DashboardEditorState) => state.startingOver

function edited(definition: DashboardDef, edit: Edit): DashboardDef {
  switch (edit.kind) {
    case 'definition':
      return edit.definition
    case 'widget':
      return withWidget(definition, edit.id, edit.patch)
    case 'filter':
      return withFilter(definition, edit.id, edit.patch)
    case 'dashboard':
      return withDashboard(definition, edit.patch)
    case 'layout':
      return withLayout(definition, edit.layout)
    case 'text':
      return withText(definition, edit.id, edit.markdown)
  }
}

function stepped(
  state: DashboardEditorState,
  next: DraftStack,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  exec({ type: 'send-draft', definition: next.current })
  exec({ type: 'keep-stack', stack: next })
  return { ...state, stack: next, sent: true }
}
function travelled(
  state: DashboardEditorState,
  from: DraftStack,
  next: DraftStack,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  if (next === from) return state
  const after = stepped(state, next, exec)
  const back = blockBroughtBack(from.current, next.current)
  if (back) return { ...after, selection: { kind: 'block', id: back } }
  const { selection } = state
  if (selection.kind === 'block' && !next.current.blocks.some((block) => block.id === selection.id)) {
    return { ...after, selection: { kind: 'dashboard' } }
  }
  return after
}

function blocksChanged(
  state: DashboardEditorState,
  from: DraftStack,
  change: BlockChange,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  if (change.definition === from.current) return state
  const after = stepped(state, applyDraft(from, change.definition), exec)
  const selection: Selection = change.selected
    ? { kind: 'block', id: change.selected }
    : { kind: 'dashboard' }
  return { ...after, selection }
}

function left(state: DashboardEditorState, exec: Exec<DashboardEditorEffect>): DashboardEditorState {
  exec({ type: 'leave' })
  return { ...state, leaving: true }
}

const startedAfresh = (state: DashboardEditorState): DashboardEditorState => ({
  ...initialDashboardEditor,
  leaving: state.leaving,
})

type StackEvent = Extract<DashboardEditorEvent, { base: DraftStack | null }>

function stackChanged(
  state: DashboardEditorState,
  event: StackEvent,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  if (state.startingOver) return state
  const from = state.stack ?? event.base
  if (!from) return state
  switch (event.type) {
    case 'edited': {
      const after = stepped(state, applyDraft(from, edited(from.current, event.edit), event.options), exec)
      if (event.edit.kind === 'filter' && 'default' in event.edit.patch) {
        exec({ type: 'clear-filter-value', filterId: event.edit.id })
      }
      return after
    }
    case 'block-added': {
      const after = state.selection.kind === 'block' ? state.selection.id : undefined
      const definition = withBlockAdded(from.current, event.block, after)
      return blocksChanged(state, from, { definition, selected: event.block.id }, exec)
    }
    case 'block-duplicated':
      return blocksChanged(state, from, withBlockDuplicated(from.current, event.id), exec)
    case 'block-removed':
      return blocksChanged(state, from, withoutBlock(from.current, event.id), exec)
    case 'undo-pressed':
      return travelled(state, from, undoDraft(from), exec)
    case 'redo-pressed':
      return travelled(state, from, redoDraft(from), exec)
    case 'agent-change-undone':
      return from.agent ? travelled(state, from, undoAgent(from), exec) : state
    case 'agent-change-kept': {
      const next = keepAgent(from)
      exec({ type: 'keep-stack', stack: next })
      return { ...state, stack: next }
    }
  }
}

const canAct = (state: DashboardEditorState) => !state.leaving && !state.startingOver

function agentChangeArrived(
  state: DashboardEditorState,
  event: Extract<DashboardEditorEvent, { type: 'agent-change-arrived' }>,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  if (state.startingOver) return state
  const from = state.stack ?? startDraft(event.before)
  const next = applyAgentDraft(from, event.dashboard, event.mark)
  exec({ type: 'keep-stack', stack: next })
  return { ...state, stack: next, sent: true }
}

function saveAnswered(
  state: DashboardEditorState,
  answer: SaveAnswer | null,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  if (answer === null || answer.saved) return left(state, exec)
  const widget = answer.errors[0]?.widget
  return widget ? { ...state, selection: { kind: 'block', id: widget } } : state
}

export function dashboardEditorReducer(
  state: DashboardEditorState,
  event: DashboardEditorEvent,
  exec: Exec<DashboardEditorEffect>,
): DashboardEditorState {
  switch (event.type) {
    case 'edited':
    case 'block-added':
    case 'block-duplicated':
    case 'block-removed':
    case 'undo-pressed':
    case 'redo-pressed':
    case 'agent-change-kept':
    case 'agent-change-undone':
      return stackChanged(state, event, exec)
    case 'draft-change-heard':
      if (!state.startingOver) exec({ type: 'fetch-agent-change', change: event.change })
      return state
    case 'agent-change-arrived':
      return agentChangeArrived(state, event, exec)
    case 'selected':
      return { ...state, selection: event.selection }
    case 'preview-switched':
      exec({ type: 'report-preview', on: event.on })
      return { ...state, preview: event.on }
    case 'done-pressed':
      if (canAct(state)) exec({ type: 'save-draft' })
      return state
    case 'discard-pressed':
      if (canAct(state)) exec({ type: 'discard-draft' })
      return state
    case 'save-answered':
      return saveAnswered(state, event.answer, exec)
    case 'draft-discarded':
      return left(state, exec)
    case 'start-over-pressed':
      if (!canAct(state)) return state
      exec({ type: 'start-over' })
      return { ...state, startingOver: true }
    case 'started-over':
      exec({ type: 'report-started-over' })
      return startedAfresh(state)
    case 'start-over-failed':
      return { ...state, startingOver: false }
    case 'editing-stopped':
      if (!state.leaving) return state
      exec({ type: 'forget-draft-results' })
      return initialDashboardEditor
  }
}

export type SaveOutcome = { answer: SaveAnswer | null } | { error: Error; stale: boolean }

export type SaveToastAction = 'start-over'

export type SaveToast =
  | {
      type: 'undo'
      message: string
      warning: string | undefined
      commit: Extract<SaveAnswer, { saved: true }>['commit']
      undone: string
    }
  | {
      type: 'error'
      title: string
      description?: string
      timeout?: number
      action?: { label: string; does: SaveToastAction }
    }
  | { type: 'report'; error: Error; what: string }

export function saveToast(outcome: SaveOutcome): SaveToast | undefined {
  if ('error' in outcome) {
    if (!outcome.stale) return { type: 'report', error: outcome.error, what: 'save the dashboard' }
    return {
      type: 'error',
      title: 'Someone else saved this dashboard while you edited',
      description: 'Your changes are still here, but saving them would overwrite theirs.',
      timeout: 0,
      action: { label: 'Start again from theirs', does: 'start-over' },
    }
  }
  const { answer } = outcome
  if (answer === null) return undefined
  if (answer.saved) {
    return {
      type: 'undo',
      message: 'Dashboard saved',
      warning: unresolvedNote(answer.dashboard.blocks, answer.unresolved),
      commit: answer.commit,
      undone: 'Dashboard change undone',
    }
  }
  return { type: 'error', title: "Couldn't save the dashboard", description: answer.errors[0]?.error }
}
