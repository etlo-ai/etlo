import { AgentIcon } from '~/components/agent-icon'
import type { KeyboardEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { RulerIcon, SearchIcon, type LucideIcon } from 'lucide-react'
import {
  CommunityIcon,
  ConnectorsIcon,
  DashboardIcon,
  DataIcon,
  HistoryIcon,
  MetricsIcon,
  SettingsIcon,
  TableIcon,
} from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import { Dialog, DialogContent, DialogTitle } from '~/components/ui/dialog'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemButton, ItemGroup } from '~/components/ui/item'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'
import { tableRowsAhead } from '~/features/data/tables/table-rows-query'
import { prefetchMetrics } from '~/features/metrics/metrics-queries'
import type { View } from '~/features/shell/app-sidebar'
import { clampedActiveIndex, createSearchDialogStore } from '~/features/shell/search-dialog-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { preloadWorkspaceView } from '~/workspace-content'

interface SearchResult {
  key: string
  label: string
  detail: string
  icon: LucideIcon
  action: SearchAction
  shortcut?: string
}

type SearchAction =
  | { kind: 'open'; view: View }
  | { kind: 'settings' }
  | { kind: 'ask'; text: string }
  | { kind: 'specimen' }

interface SearchDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  overview: Overview | undefined
  onNavigate: (view: View) => void
  onOpenSettings: () => void
  onPreloadSettings?: () => void
  onAsk: (text: string) => void
}

const SECTIONS: { label: string; icon: LucideIcon; action: SearchAction; shortcut?: string }[] = [
  { label: 'Agent', icon: AgentIcon, action: { kind: 'open', view: { kind: 'chat' } } },
  { label: 'Data', icon: DataIcon, action: { kind: 'open', view: { kind: 'data' } } },
  { label: 'Metrics', icon: MetricsIcon, action: { kind: 'open', view: { kind: 'metrics' } } },
  { label: 'Connectors', icon: ConnectorsIcon, action: { kind: 'open', view: { kind: 'connectors' } } },
  { label: 'Community', icon: CommunityIcon, action: { kind: 'open', view: { kind: 'community' } } },
  { label: 'History', icon: HistoryIcon, action: { kind: 'open', view: { kind: 'history' } } },
  { label: 'Settings', icon: SettingsIcon, action: { kind: 'settings' }, shortcut: 'Mod-,' },
  ...(import.meta.env.DEV
    ? [{ label: 'Design system', icon: RulerIcon, action: { kind: 'specimen' } as const }]
    : []),
]

const MAX_TABLES = 8

function searchResults(overview: Overview | undefined, query: string): SearchResult[] {
  const needle = query.trim().toLowerCase()
  const matches = (text: string) => text.toLowerCase().includes(needle)

  const dashboards = (overview?.dashboards ?? [])
    .filter((dashboard) => matches(dashboard.title))
    .map<SearchResult>((dashboard) => ({
      key: `dashboard:${dashboard.id}`,
      label: dashboard.title,
      detail: 'Dashboard',
      icon: DashboardIcon,
      action: { kind: 'open', view: { kind: 'dashboard', id: dashboard.id } },
    }))
  const sections = SECTIONS.filter((section) => matches(section.label)).map<SearchResult>((section) => ({
    key: `section:${section.label}`,
    label: section.label,
    detail: 'Go to',
    icon: section.icon,
    action: section.action,
    shortcut: section.shortcut,
  }))
  const sourceTables = (overview?.sources ?? []).flatMap((source) => source.tables.map((table) => table.name))
  const modelTables = (overview?.models ?? []).map((model) => `models.${model.name}`)
  const tableNames = needle ? [...sourceTables, ...modelTables].filter(matches).slice(0, MAX_TABLES) : []
  const tables = tableNames.map<SearchResult>((table) => ({
    key: `table:${table}`,
    label: table,
    detail: 'Table',
    icon: TableIcon,
    action: { kind: 'open', view: { kind: 'table', table } },
  }))

  const results = [...dashboards, ...sections, ...tables]
  if (needle) {
    results.push({
      key: 'ask',
      label: query.trim(),
      detail: 'Ask',
      icon: AgentIcon,
      action: { kind: 'ask', text: query.trim() },
    })
  }
  return results
}

export function SearchDialog({
  open,
  onOpenChange,
  overview,
  onNavigate,
  onOpenSettings,
  onPreloadSettings,
  onAsk,
}: SearchDialogProps) {
  const queryClient = useQueryClient()
  const search = useLocalStore(createSearchDialogStore)
  const { query, activeIndex } = useStore(search)
  const results = searchResults(overview, query)
  const active = clampedActiveIndex(activeIndex, results.length)

  function prefetchResult(result: SearchResult | undefined) {
    if (!result) return
    if (result.action.kind === 'settings') {
      onPreloadSettings?.()
      return
    }
    if (result.action.kind !== 'open') return
    const target = result.action.view
    preloadWorkspaceView(target.kind)
    switch (target.kind) {
      case 'dashboard':
        prefetchDashboard(queryClient, target.id)
        break
      case 'metrics':
        prefetchMetrics(queryClient)
        break
      case 'table':
        void queryClient.prefetchQuery(tableRowsAhead(target.table))
        break
      case 'community':
        void queryClient.prefetchQuery({ queryKey: queryKeys.community.list, queryFn: client.community.list })
        void queryClient.prefetchQuery({ queryKey: queryKeys.connectors, queryFn: client.connectors.list })
        break
      case 'history':
        void queryClient.prefetchQuery({ queryKey: queryKeys.history.list, queryFn: client.history.list })
        break
      case 'chat':
      case 'connectors':
      case 'data':
        break
    }
  }

  function choose(result: SearchResult) {
    onOpenChange(false)
    const { action } = result
    if (action.kind === 'open') onNavigate(action.view)
    else if (action.kind === 'settings') onOpenSettings()
    else if (action.kind === 'specimen') window.location.assign('?specimen')
    else onAsk(action.text)
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (results.length === 0) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const next = search.move(event.key === 'ArrowDown' ? 1 : -1, results.length)
      prefetchResult(results[next])
    } else if (event.key === 'Enter' && results[active]) {
      event.preventDefault()
      choose(results[active])
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) search.reset()
      }}
    >
      <DialogContent
        ref={search.attachOpen(open)}
        size="md"
        scrim={false}
        showCloseButton={false}
        className="top-[20%] translate-y-0 gap-0 overflow-hidden p-0"
      >
        <DialogTitle className="sr-only">Search or ask</DialogTitle>
        <InputGroup variant="flush" className="h-12 px-2">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus
            aria-label="Search dashboards and tables, or ask the agent"
            value={query}
            onChange={(event) => search.setQuery(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search dashboards and tables, or ask the agent…"
          />
        </InputGroup>
        <ItemGroup className="max-h-80 overflow-y-auto p-1.5">
          {results.map((result, index) => (
            <ItemButton
              key={result.key}
              size="list"
              selected={index === active}
              tabIndex={-1}
              onClick={() => choose(result)}
              onPointerEnter={() => prefetchResult(result)}
              onMouseMove={() => search.highlight(index)}
              className="shrink-0 data-selected:bg-accent data-selected:text-accent-foreground"
            >
              <result.icon className="text-muted-foreground size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{result.label}</span>
              <span className="text-muted-foreground shrink-0 text-xs">{result.detail}</span>
              {result.shortcut && <Shortcut keys={result.shortcut} />}
            </ItemButton>
          ))}
        </ItemGroup>
      </DialogContent>
    </Dialog>
  )
}
