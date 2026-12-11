import type { FilterValues } from '../dashboards/filters.ts'
import type { DashboardDef } from '../shared/types.ts'
import type { AgentUIMessage } from './agent.ts'
import type { EditorContext } from './editor-tools.ts'
import {
  exploreViewLines,
  exploreViewSnapshot,
  type ExploreViewContext,
  type ExploreViewSnapshot,
} from './explore-context.ts'

export interface MessageContext {
  dashboardId: string
  editor?: EditorSnapshot
  explore?: ExploreViewSnapshot
}

interface EditorSnapshot {
  selected?: SelectedBlock
  filterValues?: FilterValues
  draft?: DashboardDef
}

interface SelectedBlock {
  id: string
  type?: string
  title?: string
}

interface TurnRequestContext {
  dashboardId?: string
  editor?: EditorContext
  explore?: ExploreViewContext
}

export const CONTEXT_NOTES = `Context notes:
- Dashboard messages start with an app-added <context> note (dashboard, editor selection/filters/draft, or explore cut/point); never quote it as user input. Missing note = no open dashboard.
- A note tells what that message meant by "this", "it" or "this dashboard" (latest = current view).
- Explore cuts are unsaved. Clicked point x/series are column values; under breakdowns, series may be null or "Other" (outside top 5).`

function requestContext(
  request: TurnRequestContext,
  previousDraft: DashboardDef | undefined,
): MessageContext | undefined {
  if (!request.dashboardId) return undefined
  if (request.explore) {
    return { dashboardId: request.dashboardId, explore: exploreViewSnapshot(request.explore) }
  }
  if (!request.editor) return { dashboardId: request.dashboardId }
  const { selected, filterValues, draft } = request.editor
  const editor: EditorSnapshot = {}
  if (selected) editor.selected = selectedBlock(selected, draft)
  if (filterValues && Object.keys(filterValues).length > 0) editor.filterValues = filterValues
  if (draft !== undefined && !sameDraft(draft, previousDraft)) editor.draft = draft
  return { dashboardId: request.dashboardId, editor }
}

function sameDraft(current: DashboardDef, previous: DashboardDef | undefined) {
  return previous !== undefined && JSON.stringify(current) === JSON.stringify(previous)
}

function previousEditorDraft(
  messages: AgentUIMessage[],
  latestIndex: number,
  storedContexts: Map<string, MessageContext | undefined>,
  dashboardId: string | undefined,
): DashboardDef | undefined {
  if (!dashboardId) return undefined
  for (let index = latestIndex - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    const context = storedContexts.get(message.id)
    if (context?.dashboardId !== dashboardId || !context.editor) return undefined
    if (context.editor.draft !== undefined) return context.editor.draft
  }
  return undefined
}

function selectedBlock(id: string, draft: DashboardDef | undefined): SelectedBlock {
  const block = draft?.blocks.find((candidate) => candidate.id === id)
  if (!block) return { id }
  if (block.type === 'text') return { id, type: 'text' }
  return { id, type: block.type, title: block.title }
}

export function withContexts(
  messages: AgentUIMessage[],
  request: TurnRequestContext,
  stored: AgentUIMessage[],
  workspaceSnapshot?: string,
): AgentUIMessage[] {
  const storedContexts = new Map(stored.map((message) => [message.id, message.metadata?.context]))
  const storedWorkspaces = new Map(stored.map((message) => [message.id, message.metadata?.workspace]))
  const latestIndex = latestUserIndex(messages)
  const latest = requestContext(
    request,
    previousEditorDraft(messages, latestIndex, storedContexts, request.dashboardId),
  )
  return messages.map((message, index) => {
    if (message.role !== 'user') return message
    const context = index === latestIndex ? latest : storedContexts.get(message.id)
    const workspace = index === latestIndex ? workspaceSnapshot : storedWorkspaces.get(message.id)
    const { context: _sent, workspace: _ws, ...metadata } = message.metadata ?? {}
    return {
      ...message,
      metadata: {
        ...metadata,
        ...(context ? { context } : {}),
        ...(workspace ? { workspace } : {}),
      },
    }
  })
}

export function withContextNotes(messages: AgentUIMessage[]): AgentUIMessage[] {
  return messages.map((message) => {
    const note = contextNote(message)
    if (!note) return message
    return { ...message, parts: [{ type: 'text', text: note }, ...message.parts] }
  })
}

export function latestUserIndex(messages: AgentUIMessage[]) {
  return messages.findLastIndex((message) => message.role === 'user')
}

export function userText(message: AgentUIMessage, options?: { includeWorkspace?: boolean }) {
  const typed = message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
  const note = contextNote(message, options?.includeWorkspace ?? true)
  return (note ? [note, ...typed] : typed).join('\n')
}

function contextBlock(context: MessageContext) {
  const lines = context.explore
    ? exploreViewLines(context.dashboardId, context.explore)
    : [contextLine(context)]
  if (context.editor?.draft) {
    lines.push(`The draft as this message was sent:\n${JSON.stringify(context.editor.draft)}`)
  }
  return ['<context>', ...lines, '</context>'].join('\n')
}

function contextNote(message: AgentUIMessage, includeWorkspace = true) {
  if (message.role !== 'user') return undefined
  const blocks: string[] = []
  const workspace = includeWorkspace ? message.metadata?.workspace : undefined
  if (workspace) blocks.push(['<workspace>', workspace, '</workspace>'].join('\n'))
  if (message.metadata?.context) blocks.push(contextBlock(message.metadata.context))
  return blocks.length > 0 ? blocks.join('\n') : undefined
}

function contextLine({ dashboardId, editor }: MessageContext) {
  if (!editor) return `The user was looking at the dashboard "${dashboardId}"; get_dashboard reads it.`
  const selected = editor.selected
    ? `The selected block is ${blockName(editor.selected)}.`
    : 'No block was selected: the message is about the whole dashboard.'
  const filters = editor.filterValues
    ? `The filter values on screen (the others at their defaults): ${JSON.stringify(editor.filterValues)}`
    : 'Every filter was at its default.'
  return `The user was editing the dashboard "${dashboardId}". ${selected} ${filters}`
}

function blockName(block: SelectedBlock) {
  const details = [block.type, block.title === undefined ? undefined : `"${block.title}"`].filter(
    (detail) => detail !== undefined,
  )
  return details.length > 0 ? `"${block.id}" (${details.join(', ')})` : `"${block.id}"`
}
