import type { SettingsSection } from '~/features/settings/settings-nav'

export type EditorColumnTab = 'settings' | 'agent'
export type AgentPanelState = 'open' | 'minimized' | 'closed'

interface EditorColumn {
  editorId: string
  tab: EditorColumnTab
  open: boolean
}

export interface ShellState {
  agentPanel: AgentPanelState
  agentPanelOpened: boolean
  editor: EditorColumn | undefined
  searchOpen: boolean
  settingsSection: SettingsSection | undefined
  lastSettingsSection: SettingsSection
}

export type ShellEvent =
  | { type: 'column-toggled' }
  | { type: 'agent-minimized' }
  | { type: 'agent-closed' }
  | { type: 'agent-called' }
  | { type: 'dashboard-opened-from-chat' }
  | { type: 'editor-opened'; editorId: string; preview: boolean }
  | { type: 'editor-closed' }
  | { type: 'tab-picked'; tab: EditorColumnTab }
  | { type: 'agent-called-from-editor' }
  | { type: 'preview-started' }
  | { type: 'preview-ended' }
  | { type: 'draft-started-over'; editorId: string }
  | { type: 'search-opened' }
  | { type: 'search-closed' }
  | { type: 'search-shortcut-pressed' }
  | { type: 'settings-opened'; section: SettingsSection }
  | { type: 'settings-section-picked'; section: SettingsSection }
  | { type: 'settings-closed' }
  | { type: 'settings-shortcut-pressed' }
  | { type: 'workspace-closed' }

export const initialShell: ShellState = {
  agentPanel: 'closed',
  agentPanelOpened: false,
  editor: undefined,
  searchOpen: false,
  settingsSection: undefined,
  lastSettingsSection: 'general',
}

function withEditor(state: ShellState, change: Partial<EditorColumn>): ShellState {
  return state.editor ? { ...state, editor: { ...state.editor, ...change } } : state
}

export function shellReducer(state: ShellState, event: ShellEvent): ShellState {
  switch (event.type) {
    case 'column-toggled':
      if (state.editor) return withEditor(state, { open: !state.editor.open })
      return {
        ...state,
        agentPanel: state.agentPanel === 'open' ? 'minimized' : 'open',
        agentPanelOpened: true,
      }
    case 'agent-minimized':
      return state.editor ? state : { ...state, agentPanel: 'minimized' }
    case 'agent-closed':
      return state.editor ? state : { ...state, agentPanel: 'closed' }
    case 'agent-called':
    case 'dashboard-opened-from-chat':
      return { ...state, agentPanel: 'open', agentPanelOpened: true }
    case 'editor-opened':
      return {
        ...state,
        agentPanelOpened: true,
        editor: { editorId: event.editorId, tab: 'settings', open: !event.preview },
      }
    case 'editor-closed':
      return { ...state, editor: undefined }
    case 'tab-picked':
      return withEditor(state, { tab: event.tab })
    case 'agent-called-from-editor':
      if (!state.editor) return { ...state, agentPanel: 'open', agentPanelOpened: true }
      return withEditor(state, { tab: 'agent', open: true })
    case 'preview-started':
      return withEditor(state, { open: false })
    case 'preview-ended':
      return withEditor(state, { open: true })
    case 'draft-started-over':
      if (state.editor?.editorId !== event.editorId) return state
      return withEditor(state, { tab: 'settings', open: true })
    case 'search-opened':
      return { ...state, searchOpen: true }
    case 'search-closed':
      return { ...state, searchOpen: false }
    case 'search-shortcut-pressed':
      return { ...state, searchOpen: !state.searchOpen }
    case 'settings-opened':
    case 'settings-section-picked':
      return { ...state, settingsSection: event.section, lastSettingsSection: event.section }
    case 'settings-shortcut-pressed':
      return { ...state, settingsSection: 'general', lastSettingsSection: 'general' }
    case 'settings-closed':
      return { ...state, settingsSection: undefined }
    case 'workspace-closed':
      return initialShell
  }
}

export const agentPanelState = (state: ShellState): AgentPanelState => state.agentPanel

export const agentPanelOpened = (state: ShellState): boolean => state.agentPanelOpened

export const columnOpen = (state: ShellState) =>
  state.editor ? state.editor.open : state.agentPanel === 'open'

export const columnHeldBy = (state: ShellState, editorId: string) => state.editor?.editorId === editorId

export const openedForEdit = (state: ShellState) => state.editor?.open === true

export const editorTabShown = (state: ShellState, onAgentPage: boolean) =>
  onAgentPage ? undefined : state.editor?.tab

export const chatCovered = (state: ShellState, onAgentPage: boolean) =>
  editorTabShown(state, onAgentPage) === 'settings'

export const searchOpen = (state: ShellState) => state.searchOpen

export const settingsSection = (state: ShellState) => state.settingsSection

export const displayedSettingsSection = (state: ShellState) =>
  state.settingsSection ?? state.lastSettingsSection
