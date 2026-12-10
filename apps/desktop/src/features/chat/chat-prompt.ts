import { SearchIcon, type LucideIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import { ConnectorsIcon, DashboardIcon, LineChartIcon } from '~/components/icons'
import type { EditorTarget } from '~/features/shell/editor-column'

export interface ChatSuggestion {
  text: string
  icon: LucideIcon
}

export interface FloatingChatSuggestion extends ChatSuggestion {
  label: string
}

interface GeneralSuggestion extends ChatSuggestion {
  needsDashboard?: boolean
}

const EDITOR_SUGGESTIONS: Record<Exclude<EditorTarget, 'none'>, readonly string[]> = {
  block: ['Show it as a line', 'Stack it and show values', 'Add an axis title'],
  dashboard: ['Add a heading called Pipeline', 'Add a filter by owner', 'Make the first chart full width'],
}

const GENERAL_SUGGESTIONS: readonly GeneralSuggestion[] = [
  { text: 'Add win rate by owner per quarter to this dashboard', icon: LineChartIcon, needsDashboard: true },
  { text: 'Which industries have the most stalled pipeline?', icon: SearchIcon },
  {
    text: 'Build a deal velocity dashboard: time from created to closed, by stage and owner',
    icon: DashboardIcon,
  },
]

const FLOATING_DASHBOARD_SUGGESTIONS: readonly FloatingChatSuggestion[] = [
  {
    label: 'Explain this dashboard',
    text: 'Summarize the key trends and anomalies on this dashboard',
    icon: SearchIcon,
  },
  {
    label: 'Add a new chart',
    text: 'Add win rate by owner per quarter to this dashboard',
    icon: LineChartIcon,
  },
  {
    label: 'Connect a source',
    text: 'Connect a new data source to this workspace',
    icon: ConnectorsIcon,
  },
]

const FLOATING_GENERAL_SUGGESTIONS: readonly FloatingChatSuggestion[] = [
  {
    label: 'Connect a source',
    text: 'Connect a new data source to this workspace',
    icon: ConnectorsIcon,
  },
  {
    label: 'Build a dashboard',
    text: 'Build a deal velocity dashboard: time from created to closed, by stage and owner',
    icon: DashboardIcon,
  },
  {
    label: 'Explore a question',
    text: 'Which industries have the most stalled pipeline?',
    icon: SearchIcon,
  },
]

export function chatPlaceholder(
  dashboardId: string | undefined,
  editorTarget: EditorTarget,
  dashboardTitle?: string,
): string {
  switch (editorTarget) {
    case 'block':
      return 'Change this block…'
    case 'dashboard':
      return 'Change this dashboard…'
    case 'none':
      if (!dashboardId) return 'Ask about your data…'
      return dashboardTitle ? `Ask about ${dashboardTitle}…` : 'Ask about this dashboard…'
  }
}

export function chatSuggestions(
  dashboardId: string | undefined,
  editorTarget: EditorTarget,
): ChatSuggestion[] {
  if (editorTarget !== 'none') {
    return EDITOR_SUGGESTIONS[editorTarget].map((text) => ({ text, icon: AgentIcon }))
  }
  return GENERAL_SUGGESTIONS.filter((suggestion) => dashboardId || !suggestion.needsDashboard)
}

export function floatingChatSuggestions(dashboardId: string | undefined): readonly FloatingChatSuggestion[] {
  return dashboardId ? FLOATING_DASHBOARD_SUGGESTIONS : FLOATING_GENERAL_SUGGESTIONS
}
