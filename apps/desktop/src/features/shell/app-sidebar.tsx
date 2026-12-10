import type { MouseEvent, ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { SearchIcon } from 'lucide-react'
import {
  CommunityIcon,
  ConnectorsIcon,
  DataIcon,
  HistoryIcon,
  MetricsIcon,
  NewChatIcon,
} from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
} from '~/components/ui/sidebar'
import { prefetchMetrics } from '~/features/metrics/metrics-queries'
import { client, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { ConnectionStatus } from '~/features/shell/connection-status'
import { DashboardSidebar } from '~/features/shell/dashboard-sidebar'
import { SidebarResizeHandle } from '~/features/shell/sidebar-resize-handle'
import { SidebarSection } from '~/features/shell/sidebar-section'
import { UpdateButton } from '~/features/shell/update-button'
import { UserMenu } from '~/features/shell/user-menu'
import { useSyncProgress } from '~/hooks/use-sync-progress'
import { plural } from '~/lib/format'

export type View =
  | { kind: 'dashboard'; id: string }
  | { kind: 'chat' }
  | { kind: 'data' }
  | { kind: 'metrics' }
  | { kind: 'table'; table: string }
  | { kind: 'connectors' }
  | { kind: 'community' }
  | { kind: 'history' }

function MetricsNavItem({
  view,
  onNavigate,
  onPreload,
}: {
  view: View | undefined
  onNavigate: (view: View, inNewTab?: boolean) => void
  onPreload: () => void
}) {
  const queryClient = useQueryClient()
  const active = view?.kind === 'metrics'
  const prefetch = () => {
    onPreload()
    if (!active) prefetchMetrics(queryClient)
  }
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        onClick={(event: MouseEvent) => onNavigate({ kind: 'metrics' }, event.metaKey || event.ctrlKey)}
        onAuxClick={(event: MouseEvent) => {
          if (event.button !== 1) return
          event.preventDefault()
          onNavigate({ kind: 'metrics' }, true)
        }}
        onPointerEnter={prefetch}
        onPointerDown={prefetch}
        onFocus={prefetch}
      >
        <MetricsIcon />
        <span>Metrics</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

interface SidebarPreload {
  view: (view: View) => void
  search: () => void
  chat: () => void
  settings: () => void
}

interface AppSidebarProps {
  overview: Overview | undefined
  view: View | undefined
  onNavigate: (view: View, inNewTab?: boolean) => void
  onNavigateInCurrentTab: (view: View) => void
  onPreload: SidebarPreload
  onOpenSettings: () => void
  onSearch: () => void
  onNewChat: () => void
}

function SyncStatus() {
  const syncingCount = useSyncProgress((progress) => Object.keys(progress).length)
  return (
    <p className="text-muted-foreground px-2 text-xs">
      {syncingCount > 0 ? `Syncing ${plural(syncingCount, 'source')}…` : 'All data stored locally'}
    </p>
  )
}

interface RaisedRowProps {
  onClick: () => void
  onPreload: () => void
  children: ReactNode
}

function RaisedRow({ onClick, onPreload, children }: RaisedRowProps) {
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          variant="outline"
          size="raised"
          onClick={onClick}
          onPointerEnter={onPreload}
          onPointerDown={onPreload}
          onFocus={onPreload}
        >
          {children}
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

export function AppSidebar({
  overview,
  view,
  onNavigate,
  onNavigateInCurrentTab,
  onPreload,
  onOpenSettings,
  onSearch,
  onNewChat,
}: AppSidebarProps) {
  const queryClient = useQueryClient()
  const prefetchCommunity = () => {
    onPreload.view({ kind: 'community' })
    void queryClient.prefetchQuery({ queryKey: queryKeys.community.list, queryFn: client.community.list })
    void queryClient.prefetchQuery({ queryKey: queryKeys.connectors, queryFn: client.connectors.list })
  }
  const prefetchHistory = () => {
    onPreload.view({ kind: 'history' })
    void queryClient.prefetchQuery({ queryKey: queryKeys.history.list, queryFn: client.history.list })
  }
  return (
    <Sidebar variant="inset">
      <SidebarResizeHandle />
      <SidebarHeader className="pt-0">
        <div className="h-12 [-webkit-app-region:drag]" />
        <RaisedRow onClick={onSearch} onPreload={onPreload.search}>
          <SearchIcon />
          <span className="min-w-0 flex-1 truncate">Search or ask</span>
          <Shortcut keys="Mod-K" />
        </RaisedRow>
      </SidebarHeader>

      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <RaisedRow onClick={onNewChat} onPreload={onPreload.chat}>
              <NewChatIcon tone="agent" />
              <span className="min-w-0 flex-1 truncate">New chat</span>
              <span className="flex opacity-0 group-focus-within/menu-item:opacity-100 group-hover/menu-item:opacity-100">
                <Shortcut keys="Mod-N" />
              </span>
            </RaisedRow>
          </SidebarGroupContent>
        </SidebarGroup>

        <DashboardSidebar
          overview={overview}
          view={view}
          onNavigate={onNavigate}
          onNavigateInCurrentTab={onNavigateInCurrentTab}
        />

        <SidebarSection label="Workspace">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={view?.kind === 'community'}
                onClick={(event: MouseEvent) =>
                  onNavigate({ kind: 'community' }, event.metaKey || event.ctrlKey)
                }
                onAuxClick={(event: MouseEvent) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  onNavigate({ kind: 'community' }, true)
                }}
                onPointerEnter={prefetchCommunity}
                onPointerDown={prefetchCommunity}
                onFocus={prefetchCommunity}
              >
                <CommunityIcon />
                <span>Community</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={view?.kind === 'data' || view?.kind === 'table'}
                onClick={(event: MouseEvent) => onNavigate({ kind: 'data' }, event.metaKey || event.ctrlKey)}
                onAuxClick={(event: MouseEvent) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  onNavigate({ kind: 'data' }, true)
                }}
                onPointerEnter={() => onPreload.view({ kind: 'data' })}
                onPointerDown={() => onPreload.view({ kind: 'data' })}
                onFocus={() => onPreload.view({ kind: 'data' })}
              >
                <DataIcon />
                <span>Data</span>
              </SidebarMenuButton>
              {overview && <SidebarMenuBadge>{overview.sources.length}</SidebarMenuBadge>}
            </SidebarMenuItem>
            <MetricsNavItem
              view={view}
              onNavigate={onNavigate}
              onPreload={() => onPreload.view({ kind: 'metrics' })}
            />
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={view?.kind === 'connectors'}
                onClick={(event: MouseEvent) =>
                  onNavigate({ kind: 'connectors' }, event.metaKey || event.ctrlKey)
                }
                onAuxClick={(event: MouseEvent) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  onNavigate({ kind: 'connectors' }, true)
                }}
                onPointerEnter={() => onPreload.view({ kind: 'connectors' })}
                onPointerDown={() => onPreload.view({ kind: 'connectors' })}
                onFocus={() => onPreload.view({ kind: 'connectors' })}
              >
                <ConnectorsIcon />
                <span>Connectors</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton
                isActive={view?.kind === 'history'}
                onClick={(event: MouseEvent) =>
                  onNavigate({ kind: 'history' }, event.metaKey || event.ctrlKey)
                }
                onAuxClick={(event: MouseEvent) => {
                  if (event.button !== 1) return
                  event.preventDefault()
                  onNavigate({ kind: 'history' }, true)
                }}
                onPointerEnter={prefetchHistory}
                onPointerDown={prefetchHistory}
                onFocus={prefetchHistory}
              >
                <HistoryIcon />
                <span>History</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarSection>
      </SidebarContent>

      <SidebarFooter>
        <SyncStatus />
        <UpdateButton />
        <ConnectionStatus />
        <UserMenu
          workspacePath={overview?.workspace}
          onOpenSettings={onOpenSettings}
          onPreloadSettings={onPreload.settings}
        />
      </SidebarFooter>
    </Sidebar>
  )
}
