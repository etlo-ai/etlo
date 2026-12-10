import type { ComponentType, KeyboardEvent, MouseEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { CheckIcon, ChevronDownIcon, PinIcon, PlusIcon, SearchIcon, XIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import {
  CommunityIcon,
  ConnectorsIcon,
  DashboardIcon,
  DataIcon,
  HistoryIcon,
  MetricsIcon,
  SqlIcon,
  TableIcon,
} from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import { Button } from '~/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '~/components/ui/context-menu'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemButton, ItemGroup } from '~/components/ui/item'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'
import { prefetchMetrics } from '~/features/metrics/metrics-queries'
import { attachTabStripFade, createTabDragStore, createTabSearchStore } from '~/features/shell/tab-bar-store'
import { TAB_DRAG_PLUGINS, TAB_SENSORS, TAB_SORTABLE_PLUGINS } from '~/features/shell/tab-drag'
import type { WorkspaceView } from '~/hooks/workspace-view'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

type TabKind = WorkspaceView['kind']

interface TabBarItem {
  id: string
  kind: TabKind
  title: string
  pinned: boolean
  dashboardId?: string
}

interface TabBarActions {
  onActivate: (id: string) => void
  onClose: (id: string) => void
  onCloseOthers: (id: string) => void
  onCloseRight: (id: string) => void
  onReopenClosed: () => void
  onTogglePin: (id: string) => void
  onDuplicate: (id: string) => void
  onReorder: (fromId: string, toId: string) => void
  onNewTab: () => void
  onPreloadView?: (kind: TabKind) => void
}

export interface TabBarProps {
  tabs: readonly TabBarItem[]
  activeId: string
  canReopen: boolean
  actions: TabBarActions
}

const TAB_ICONS: Record<TabKind, ComponentType<{ className?: string }>> = {
  dashboard: DashboardIcon,
  explore: DashboardIcon,
  'explore-metric': MetricsIcon,
  chat: AgentIcon,
  data: DataIcon,
  metrics: MetricsIcon,
  table: TableIcon,
  sql: SqlIcon,
  connectors: ConnectorsIcon,
  community: CommunityIcon,
  history: HistoryIcon,
}

function reorderIds(order: string[], sourceId: string, targetId: string) {
  const from = order.indexOf(sourceId)
  const to = order.indexOf(targetId)
  if (from < 0 || to < 0 || from === to) return order
  const next = [...order]
  const [moved] = next.splice(from, 1)
  if (!moved) return order
  next.splice(to, 0, moved)
  return next
}

function unpinnedBounds(tabs: readonly TabBarItem[]) {
  let unpinnedCount = 0
  let lastUnpinnedIndex = -1
  tabs.forEach((tab, index) => {
    if (!tab.pinned) {
      unpinnedCount += 1
      lastUnpinnedIndex = index
    }
  })
  return { unpinnedCount, lastUnpinnedIndex }
}

export function TabBar({ tabs, activeId, canReopen, actions }: TabBarProps) {
  const dragStore = useLocalStore(createTabDragStore)
  const { dragOrder } = useStore(dragStore)
  const byId = new Map(tabs.map((tab) => [tab.id, tab]))
  const baseOrder = tabs.map((tab) => tab.id)
  const order = dragOrder ?? baseOrder
  const { unpinnedCount, lastUnpinnedIndex } = unpinnedBounds(tabs)

  function onDragEnd(event: DragEndEvent) {
    const dropped = dragStore.endDrag(event.canceled)
    if (!dropped) return
    const nextIndex = dropped.order.indexOf(dropped.sourceId)
    const targetId = baseOrder[nextIndex]
    if (targetId && targetId !== dropped.sourceId) actions.onReorder(dropped.sourceId, targetId)
  }

  return (
    <div data-slot="tab-bar" className="flex min-w-0 items-center gap-1">
      <div
        ref={attachTabStripFade}
        data-slot="tab-strip"
        className="tab-strip-scroll flex min-w-0 items-center overflow-x-auto [-webkit-app-region:no-drag]"
      >
        <DragDropProvider
          sensors={TAB_SENSORS}
          plugins={TAB_DRAG_PLUGINS}
          onDragStart={(event) => {
            const sourceId = String(event.operation.source?.id ?? '')
            if (sourceId) dragStore.startDrag(sourceId, baseOrder)
          }}
          onDragOver={(event) => {
            const sourceId = String(event.operation.source?.id ?? '')
            const targetId = String(event.operation.target?.id ?? '')
            const source = byId.get(sourceId)
            const target = byId.get(targetId)
            if (!source || !target || source.pinned !== target.pinned) return
            dragStore.reorderDrag((current) => reorderIds(current, sourceId, targetId))
          }}
          onDragEnd={onDragEnd}
        >
          <Tabs
            value={activeId}
            onValueChange={(value) => {
              if (typeof value === 'string') actions.onActivate(value)
            }}
          >
            <TabsList variant="bar" aria-label="Open tabs">
              {order.map((id, index) => {
                const tab = byId.get(id)
                if (!tab) return null
                const canCloseOthers = unpinnedCount > (tab.pinned ? 0 : 1)
                const canCloseRight = index < lastUnpinnedIndex
                return (
                  <SortableTab
                    key={tab.id}
                    tab={tab}
                    index={index}
                    active={tab.id === activeId}
                    canCloseOthers={canCloseOthers}
                    canCloseRight={canCloseRight}
                    canReopen={canReopen}
                    actions={actions}
                  />
                )
              })}
            </TabsList>
          </Tabs>
        </DragDropProvider>
      </div>

      <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
        {tabs.length > 1 && (
          <TabSearchPopover tabs={tabs} activeId={activeId} onActivate={actions.onActivate} />
        )}
        <Button
          variant="ghost"
          size="icon"
          data-slot="new-tab-button"
          aria-label="New tab"
          tooltip={
            <>
              New tab
              <Shortcut keys="Mod-T" />
            </>
          }
          onClick={actions.onNewTab}
        >
          <PlusIcon />
        </Button>
      </div>
    </div>
  )
}

interface SortableTabProps {
  tab: TabBarItem
  index: number
  active: boolean
  canCloseOthers: boolean
  canCloseRight: boolean
  canReopen: boolean
  actions: TabBarActions
}

function TabTriggerBody({ tab, active, onClose }: { tab: TabBarItem; active: boolean; onClose: () => void }) {
  const Icon = TAB_ICONS[tab.kind]
  return (
    <>
      <Icon />
      {!tab.pinned && (
        <>
          <span className="min-w-0 flex-1 truncate">{tab.title}</span>
          <Button
            variant="ghost"
            size="icon-xs"
            tabIndex={-1}
            data-action="close-tab"
            aria-label={`Close ${tab.title}`}
            tooltip={
              <>
                Close tab
                {active && <Shortcut keys="Mod-W" />}
              </>
            }
            className={cn(
              '-mr-1.5',
              !active && 'opacity-0 group-focus-within/tab:opacity-100 group-hover/tab:opacity-100',
            )}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => {
              event.stopPropagation()
              onClose()
            }}
          >
            <XIcon />
          </Button>
        </>
      )}
    </>
  )
}

function SortableTab({
  tab,
  index,
  active,
  canCloseOthers,
  canCloseRight,
  canReopen,
  actions,
}: SortableTabProps) {
  const queryClient = useQueryClient()
  const partition = tab.pinned ? 'pinned' : 'unpinned'
  const { ref, isDragging } = useSortable({
    id: tab.id,
    index,
    type: partition,
    accept: partition,
    data: { label: tab.title },
    transition: { duration: 180, easing: 'ease' },
    plugins: TAB_SORTABLE_PLUGINS,
  })

  const prefetch = () => {
    if (active) return
    actions.onPreloadView?.(tab.kind)
    if (tab.dashboardId) {
      prefetchDashboard(queryClient, tab.dashboardId)
    } else if (tab.kind === 'metrics') {
      prefetchMetrics(queryClient)
    } else if (tab.kind === 'community') {
      void queryClient.prefetchQuery({ queryKey: queryKeys.community.list, queryFn: client.community.list })
      void queryClient.prefetchQuery({ queryKey: queryKeys.connectors, queryFn: client.connectors.list })
    } else if (tab.kind === 'history') {
      void queryClient.prefetchQuery({ queryKey: queryKeys.history.list, queryFn: client.history.list })
    }
  }

  const onAuxClick = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 1) return
    event.preventDefault()
    actions.onClose(tab.id)
  }

  const trigger = (
    <TabsTrigger
      ref={ref}
      value={tab.id}
      render={<div />}
      data-slot="header-tab"
      data-tab-id={tab.id}
      data-pinned={tab.pinned || undefined}
      aria-label={tab.pinned ? `${tab.title} (pinned)` : undefined}
      onPointerEnter={prefetch}
      onFocus={prefetch}
      onAuxClick={onAuxClick}
      className={cn(
        'group/tab relative shrink-0',
        'not-data-[selected]:hover:bg-sidebar-hover not-data-[selected]:active:bg-sidebar-accent',
        'data-[selected]:bg-background data-[selected]:shadow-[inset_0_0_0_1px_var(--sidebar-border)] dark:data-[selected]:bg-muted dark:data-[selected]:shadow-none',
        tab.pinned ? 'w-7.5 justify-center' : 'max-w-52 min-w-28',
        isDragging && 'z-(--z-sticky)',
      )}
    >
      <TabTriggerBody tab={tab} active={active} onClose={() => actions.onClose(tab.id)} />
    </TabsTrigger>
  )

  return (
    <ContextMenu>
      {tab.pinned ? (
        <Tooltip>
          <TooltipTrigger render={<ContextMenuTrigger render={trigger} />} />
          <TooltipContent>{tab.title}</TooltipContent>
        </Tooltip>
      ) : (
        <ContextMenuTrigger render={trigger} />
      )}
      <ContextMenuContent>
        <ContextMenuItem onClick={() => actions.onTogglePin(tab.id)}>
          {tab.pinned ? 'Unpin tab' : 'Pin tab'}
        </ContextMenuItem>
        <ContextMenuItem onClick={() => actions.onDuplicate(tab.id)}>Duplicate tab</ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onClick={() => actions.onClose(tab.id)}>
          Close tab
          {!tab.pinned && <Shortcut keys="Mod-W" variant="text" />}
        </ContextMenuItem>
        <ContextMenuItem disabled={!canCloseOthers} onClick={() => actions.onCloseOthers(tab.id)}>
          Close other tabs
        </ContextMenuItem>
        <ContextMenuItem disabled={!canCloseRight} onClick={() => actions.onCloseRight(tab.id)}>
          Close tabs to the right
        </ContextMenuItem>
        {canReopen && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={actions.onReopenClosed}>
              Reopen closed tab
              <Shortcut keys="Shift-Mod-T" variant="text" />
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
}

interface TabSearchPopoverProps {
  tabs: readonly TabBarItem[]
  activeId: string
  onActivate: (id: string) => void
}

function TabSearchPopover({ tabs, activeId, onActivate }: TabSearchPopoverProps) {
  const searchStore = useLocalStore(createTabSearchStore)
  const { open, query, highlightedIndex } = useStore(searchStore)
  const needle = query.trim().toLowerCase()
  const filtered = needle ? tabs.filter((tab) => tab.title.toLowerCase().includes(needle)) : tabs

  function onInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      searchStore.stepHighlight(1, filtered.length)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      searchStore.stepHighlight(-1, filtered.length)
      return
    }
    if (event.key !== 'Enter') return
    const target = filtered[highlightedIndex >= 0 ? highlightedIndex : 0]
    if (!target) return
    event.preventDefault()
    onActivate(target.id)
    searchStore.setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={searchStore.setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            data-slot="tab-list-trigger"
            aria-label="Search open tabs"
            tooltip="Search tabs"
          >
            <ChevronDownIcon />
          </Button>
        }
      />
      <PopoverContent variant="list" align="end" className="w-64">
        <InputGroup variant="flush" className="h-9 px-1">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus
            aria-label="Filter open tabs"
            placeholder="Search tabs…"
            value={query}
            onChange={(event) => searchStore.setQuery(event.target.value)}
            onKeyDown={onInputKeyDown}
          />
        </InputGroup>
        <div
          className="max-h-64 overflow-y-auto p-1"
          onPointerLeave={() => searchStore.setHighlightedIndex(-1)}
        >
          {filtered.length === 0 ? (
            <Empty size="sm">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchIcon />
                </EmptyMedia>
                <EmptyTitle>No tab by that name</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <ItemGroup>
              {filtered.map((tab, index) => {
                const Icon = TAB_ICONS[tab.kind]
                const isActive = tab.id === activeId
                const isHighlighted = index === highlightedIndex
                return (
                  <ItemButton
                    key={tab.id}
                    size="row"
                    selected={isHighlighted}
                    className="data-selected:bg-accent data-selected:text-accent-foreground"
                    onPointerEnter={() => searchStore.setHighlightedIndex(index)}
                    onClick={() => {
                      onActivate(tab.id)
                      searchStore.setOpen(false)
                    }}
                  >
                    <Icon className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                    {tab.pinned && <PinIcon className="text-muted-foreground size-3.5 shrink-0" />}
                    {isActive && <CheckIcon className="text-foreground size-3.5 shrink-0" />}
                  </ItemButton>
                )
              })}
            </ItemGroup>
          )}
        </div>
      </PopoverContent>
    </Popover>
  )
}
