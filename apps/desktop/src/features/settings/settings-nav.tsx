import { AgentIcon } from '~/components/agent-icon'
import { McpIcon } from '~/components/mcp-icon'
import type { Ref } from 'react'
import { SearchXIcon, type LucideIcon } from 'lucide-react'
import {
  AccountIcon,
  EngineIcon,
  FormattingIcon,
  InfoIcon,
  MembersIcon,
  SettingsIcon,
  SharingIcon,
  StyleIcon,
} from '~/components/icons'
import { GroupLabel } from '~/components/group-label'
import { SearchField } from '~/components/search-field'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { ItemButton } from '~/components/ui/item'

export type SettingsSection =
  | 'general'
  | 'agent'
  | 'sharing'
  | 'account'
  | 'members'
  | 'mcp-server'
  | 'appearance'
  | 'formatting'
  | 'engine'
  | 'about'

interface SectionEntry {
  id: SettingsSection
  label: string
  icon: LucideIcon
  keywords: string[]
}

interface SectionGroup {
  label: string
  sections: SectionEntry[]
}

export const SETTINGS_GROUPS: SectionGroup[] = [
  {
    label: 'Workspace',
    sections: [
      {
        id: 'general',
        label: 'General',
        icon: SettingsIcon,
        keywords: [
          'workspace',
          'name',
          'folder',
          'timezone',
          'currency',
          'week',
          'monday',
          'sunday',
          'locale',
          'community',
          'handle',
          'publish',
        ],
      },
      {
        id: 'agent',
        label: 'Agent',
        icon: AgentIcon,
        keywords: ['model', 'provider', 'api key', 'sign in', 'subscription'],
      },
      {
        id: 'sharing',
        label: 'Sharing',
        icon: SharingIcon,
        keywords: [
          'sharing',
          'tailnet',
          'tailscale',
          'network',
          'lan',
          'remote',
          'remote engines',
          'connect',
          'devices',
        ],
      },
      {
        id: 'account',
        label: 'Account',
        icon: AccountIcon,
        keywords: ['profile', 'name', 'email', 'password', 'sessions', 'sign out'],
      },
      {
        id: 'members',
        label: 'Members',
        icon: MembersIcon,
        keywords: ['invite', 'role', 'people', 'accounts'],
      },
      {
        id: 'mcp-server',
        label: 'MCP server',
        icon: McpIcon,
        keywords: ['access token', 'claude code', 'claude desktop', 'cursor', 'loopback', 'stdio'],
      },
    ],
  },
  {
    label: 'This app',
    sections: [
      {
        id: 'appearance',
        label: 'Appearance',
        icon: StyleIcon,
        keywords: ['theme', 'themes', 'dark', 'light', 'system', 'colors', 'look'],
      },
      {
        id: 'formatting',
        label: 'Formatting',
        icon: FormattingIcon,
        keywords: ['locale', 'region', 'number', 'date', 'time', 'clock', '24-hour', '12-hour', 'decimal'],
      },
      {
        id: 'engine',
        label: 'Engine',
        icon: EngineIcon,
        keywords: ['data engine', 'memory', 'threads', 'syncs', 'storage', 'warehouse', 'compact', 'cache'],
      },
      { id: 'about', label: 'About', icon: InfoIcon, keywords: ['version', 'updates', 'logs', 'credits'] },
    ],
  },
]

export function hiddenSettingsSections({
  auth,
  setup,
  signedIn,
  canManage,
  hasDesktop,
}: {
  auth: 'token' | 'session' | undefined
  setup?: boolean
  signedIn: boolean
  canManage: boolean
  hasDesktop: boolean
}): SettingsSection[] {
  const accounts = auth === 'session' && !setup && signedIn
  return [
    ...(hasDesktop ? [] : (['sharing'] as const)),
    ...(accounts ? [] : (['account'] as const)),
    ...(accounts && canManage ? [] : (['members'] as const)),
  ]
}

function visibleGroups(query: string, hidden: SettingsSection[]): SectionGroup[] {
  const needle = query.trim().toLowerCase()
  const matches = (entry: SectionEntry) =>
    [entry.label, ...entry.keywords].some((text) => text.toLowerCase().includes(needle))
  return SETTINGS_GROUPS.map((group) => ({
    ...group,
    sections: group.sections.filter((entry) => !hidden.includes(entry.id) && matches(entry)),
  })).filter((group) => group.sections.length > 0)
}

interface SettingsNavProps {
  section: SettingsSection
  onSelect: (section: SettingsSection) => void
  hidden: SettingsSection[]
  query: string
  onQueryChange: (query: string) => void
  searchRef: Ref<HTMLInputElement>
}

export function SettingsNav({
  section,
  onSelect,
  hidden,
  query,
  onQueryChange,
  searchRef,
}: SettingsNavProps) {
  const groups = visibleGroups(query, hidden)
  const firstMatch = groups[0]?.sections[0]
  return (
    <nav aria-label="Settings sections" className="text-sidebar-foreground flex flex-col gap-4 p-2">
      <SearchField
        ref={searchRef}
        value={query}
        onValueChange={onQueryChange}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && firstMatch) onSelect(firstMatch.id)
        }}
        placeholder="Search settings…"
        aria-label="Search settings"
        shortcut="/"
        className="w-full"
      />
      {groups.length === 0 && (
        <Empty size="sm">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchXIcon />
            </EmptyMedia>
            <EmptyTitle>No matching settings</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      {groups.map((group) => (
        <div key={group.label} className="flex flex-col gap-1.5">
          <GroupLabel className="px-2">{group.label}</GroupLabel>
          <div className="flex flex-col gap-0.5">
            {group.sections.map(({ id, label, icon: Icon }) => (
              <ItemButton
                key={id}
                variant="sidebar"
                size="nav"
                selected={section === id}
                aria-current={section === id ? 'page' : undefined}
                onClick={() => onSelect(id)}
              >
                <Icon className="shrink-0" />
                {label}
              </ItemButton>
            ))}
          </div>
        </div>
      ))}
    </nav>
  )
}
