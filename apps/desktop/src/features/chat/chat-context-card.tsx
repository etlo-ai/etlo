import type { ReactNode } from 'react'
import { useMutation, useQueries, useQuery } from '@tanstack/react-query'
import { ChevronDownIcon, FileDiffIcon, LaptopIcon, RefreshCwIcon, UnplugIcon } from 'lucide-react'
import { DashboardIcon, DataIcon, EngineIcon, SettingsIcon, WorkspaceIcon } from '~/components/icons'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Item, ItemButton, ItemMedia } from '~/components/ui/item'
import { MODAL_SURFACE } from '~/components/ui/surface'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuGroup,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { ConnectorLogo } from '~/components/connector-logo'
import { toast } from '~/components/ui/toast'
import { createSourceRowsStore } from '~/features/chat/chat-context-card-store'
import { activeTurnHistoryEntries } from '~/features/chat/turn-changes'
import { liveSync, stateLine } from '~/features/data/sources/source-state'
import { diffQuery } from '~/features/history/diff-query'
import { countLineChanges } from '~/features/history/line-diff'
import { useNow } from '~/hooks/use-now'
import { useSyncProgress } from '~/hooks/use-sync-progress'
import {
  desktop,
  disconnect,
  embedded,
  isLocalHost,
  machineName,
  thisComputer,
  type DesktopBridge,
} from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type AgentUIMessage, type FileDiff, type HistoryEntry, type Overview } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { formatValue, plural } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

// UI SDK: a radio group's value can't be undefined, which makes it uncontrolled.
const NO_DASHBOARD = ''

const CHANGE_KINDS = ['dashboard', 'model', 'source', 'connector'] as const

const EMPTY_TURN_IDS: string[] = []

export function turnIdsKey(messages: readonly AgentUIMessage[]): string {
  return messages.flatMap((message) => message.metadata?.turnId ?? []).join('\0')
}

interface ChatContextCardProps {
  dashboardId: string | undefined
  onPickDashboard: (id: string | undefined) => void
  turnIdsKey: string
  onOpenHistory: () => void
  onManageEngines: () => void
  className?: string
}

export function ChatContextCard({
  dashboardId,
  onPickDashboard,
  turnIdsKey: key,
  onOpenHistory,
  onManageEngines,
  className,
}: ChatContextCardProps) {
  const overview = useQuery({ queryKey: queryKeys.overview, queryFn: () => client.overview() })
  if (!overview.data) return null
  const picked = overview.data.dashboards.find((dashboard) => dashboard.id === dashboardId)
  const turnIds = key ? key.split('\0') : EMPTY_TURN_IDS
  return (
    <div
      data-slot="chat-context-card"
      className={cn(MODAL_SURFACE, 'flex w-64 flex-col p-1.5 text-ui select-none', className)}
    >
      <MachineRow onManageEngines={onManageEngines} />
      <SourceRows
        key={picked?.id ?? 'all'}
        sources={overview.data.sources}
        pickedSourceIds={picked?.sources}
      />
      <DashboardRow dashboards={overview.data.dashboards} current={picked} onPick={onPickDashboard} />
      <div aria-hidden className="bg-divider mx-1 my-1.5 h-px" />
      <ChangesRow turnIds={turnIds} onOpen={onOpenHistory} />
    </div>
  )
}

function Trailing({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground ml-auto shrink-0 text-xs tabular-nums">{children}</span>
}

function RowChevron() {
  return (
    <ItemMedia className="text-muted-foreground">
      <ChevronDownIcon />
    </ItemMedia>
  )
}

function MachineRow({ onManageEngines }: { onManageEngines: () => void }) {
  if (desktop) return <LocalMachineRow bridge={desktop} onManageEngines={onManageEngines} />
  if (embedded) return <RemoteMachineRow />
  const local = isLocalHost(location.hostname)
  return (
    <Item size="list">
      <ItemMedia>{local ? <LaptopIcon /> : <EngineIcon />}</ItemMedia>
      <span className="truncate">{local ? thisComputer : machineName(location.hostname)}</span>
      <Trailing>{local ? 'Local' : 'Remote'}</Trailing>
    </Item>
  )
}

function LocalMachineRow({
  bridge,
  onManageEngines,
}: {
  bridge: DesktopBridge
  onManageEngines: () => void
}) {
  const connections = useQuery({ queryKey: queryKeys.connections, queryFn: () => bridge.connections.list() })
  const connect = useMutation({
    mutationFn: (url: string) => bridge.connections.open(url),
    onError: (error) => toast({ title: "Couldn't connect", description: error.message, type: 'error' }),
  })
  const others = connections.data ?? []
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<ItemButton size="list" />}>
        <ItemMedia>
          <LaptopIcon />
        </ItemMedia>
        <span className="truncate">{thisComputer}</span>
        <Trailing>Local</Trailing>
        <RowChevron />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onClick={() => void bridge.openWorkspace()}>
          <WorkspaceIcon />
          Open workspace folder
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {others.length > 0 && (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel>Switch to</DropdownMenuLabel>
              {others.map((connection) => (
                <DropdownMenuItem
                  key={connection.url}
                  disabled={connect.isPending}
                  onClick={() => connect.mutate(connection.url)}
                >
                  <EngineIcon />
                  <span className="truncate">{machineName(connection.name)}</span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        <DropdownMenuItem onClick={onManageEngines}>
          <SettingsIcon />
          Manage engines…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function RemoteMachineRow() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<ItemButton size="list" />}>
        <ItemMedia>
          <EngineIcon />
        </ItemMedia>
        <span className="truncate">{machineName(location.hostname)}</span>
        <Trailing>Remote</Trailing>
        <RowChevron />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuGroup>
          <DropdownMenuLabel className="truncate">{location.host}</DropdownMenuLabel>
          <DropdownMenuItem onClick={disconnect}>
            <UnplugIcon />
            Disconnect
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type Source = Overview['sources'][number]

const SOURCE_ROWS = 4

interface SourceRowsProps {
  sources: Source[]
  pickedSourceIds: string[] | undefined
}

function SourceRows({ sources, pickedSourceIds }: SourceRowsProps) {
  const rows = useLocalStore(createSourceRowsStore)
  const expanded = useStore(rows)
  if (sources.length === 0) {
    return (
      <Item size="list" className="text-muted-foreground">
        <ItemMedia>
          <DataIcon />
        </ItemMedia>
        No data yet
      </Item>
    )
  }
  const picked = sources.filter((source) => pickedSourceIds?.includes(source.id))
  const narrowed = picked.length > 0
  const ordered = narrowed ? [...picked, ...sources.filter((source) => !picked.includes(source))] : sources
  const folded = narrowed ? picked : ordered.slice(0, SOURCE_ROWS - 1)
  const foldable = narrowed ? picked.length < sources.length : sources.length > SOURCE_ROWS
  const shown = foldable && !expanded ? folded : ordered
  const hidden = ordered.length - folded.length
  const foldLabel = narrowed ? plural(hidden, 'other source') : `${hidden} more`
  return (
    <>
      {shown.map((source) => (
        <SourceRow key={source.id} source={source} />
      ))}
      {foldable && (
        <ItemButton size="list" aria-expanded={expanded} onClick={rows.toggle}>
          <ItemMedia className="text-muted-foreground">
            <ChevronDownIcon className={cn(expanded && 'rotate-180')} />
          </ItemMedia>
          <span className="text-muted-foreground">{expanded ? 'Show fewer' : foldLabel}</span>
        </ItemButton>
      )}
    </>
  )
}

const STATUS_TONE = {
  ok: 'ok',
  idle: 'idle',
  syncing: 'info',
  warning: 'warning',
  failed: 'error',
} as const

function SourceRow({ source }: { source: Source }) {
  const sync = useSyncProgress((all) => liveSync(source, all[source.id]))
  const now = useNow()
  const start = useMutation({
    mutationFn: () => client.sources.sync(source.id),
    onError: (error) => reportError(error, `sync ${source.name}`),
  })
  const syncing = sync !== null
  const [tone, status] = stateLine(source.state, sync, now)
  return (
    <Item size="list" className="group/source relative">
      <ItemMedia>
        <ConnectorLogo id={source.connector} size={14} />
      </ItemMedia>
      <span className="min-w-0 flex-1 truncate">{source.name}</span>
      <span
        className={cn(
          'flex shrink-0',
          !syncing && 'group-focus-within/source:invisible group-hover/source:invisible',
        )}
      >
        <Status tone={STATUS_TONE[tone]} label={status} pending={sync === 'syncing'} />
      </span>
      {!syncing && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Sync ${source.name} now`}
          tooltip="Sync now"
          pending={start.isPending}
          className="absolute right-0.5 opacity-0 group-hover/source:opacity-100 focus-visible:opacity-100"
          onClick={() => start.mutate()}
        >
          <RefreshCwIcon />
        </Button>
      )}
    </Item>
  )
}

interface DashboardRowProps {
  dashboards: Overview['dashboards']
  current: Overview['dashboards'][number] | undefined
  onPick: (id: string | undefined) => void
}

function DashboardRow({ dashboards, current, onPick }: DashboardRowProps) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<ItemButton size="list" />}>
        <ItemMedia>
          <DashboardIcon />
        </ItemMedia>
        <span className={cn('min-w-0 flex-1 truncate', !current && 'text-muted-foreground')}>
          {current?.title ?? 'No dashboard'}
        </span>
        <RowChevron />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuRadioGroup
          value={current?.id ?? NO_DASHBOARD}
          onValueChange={(value: string) => onPick(value === NO_DASHBOARD ? undefined : value)}
        >
          {dashboards.map((dashboard) => (
            <DropdownMenuRadioItem key={dashboard.id} value={dashboard.id}>
              {dashboard.title}
            </DropdownMenuRadioItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuRadioItem value={NO_DASHBOARD}>No dashboard</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function ChangesRow({ turnIds, onOpen }: { turnIds: string[]; onOpen: () => void }) {
  const history = useQuery({
    queryKey: queryKeys.history.list,
    queryFn: client.history.list,
    enabled: turnIds.length > 0,
  })
  const entries = activeTurnHistoryEntries(history.data ?? [], turnIds)
  const summary = changeSummary(entries)
  const lines = useLineChanges(entries)
  return (
    <ItemButton size="list" aria-label={`Changes: ${summary || 'none yet'}`} onClick={onOpen}>
      <ItemMedia className="text-muted-foreground">
        <FileDiffIcon />
      </ItemMedia>
      <span className={cn('truncate', !summary && 'text-muted-foreground')}>{summary || 'Changes'}</span>
      {!summary ? (
        <Trailing>none yet</Trailing>
      ) : (
        lines && (
          <span className="ml-auto flex shrink-0 gap-1.5 font-mono text-xs tabular-nums">
            <span className="text-success-foreground">+{formatValue(lines.added)}</span>
            <span className="text-destructive-foreground">−{formatValue(lines.removed)}</span>
          </span>
        )
      )}
    </ItemButton>
  )
}

function useLineChanges(entries: HistoryEntry[]) {
  return useQueries({
    queries: entries.map((entry) => diffQuery(entry.id)),
    combine: (results) => {
      if (results.some((result) => !result.data)) return undefined
      const files = results.flatMap((result) => result.data ?? [])
      return files.reduce(
        (total, file) => {
          const counted = countLines(file)
          return { added: total.added + counted.added, removed: total.removed + counted.removed }
        },
        { added: 0, removed: 0 },
      )
    },
  })
}

function countLines(file: FileDiff) {
  if (file.omitted) return { added: 0, removed: 0 }
  return countLineChanges(file.before, file.after)
}

function changeSummary(entries: HistoryEntry[]) {
  const touched = new Set(
    entries.flatMap((entry) =>
      entry.files.flatMap((file) => (file.name ? [`${file.kind}:${file.name}`] : [])),
    ),
  )
  const counts = CHANGE_KINDS.map((kind) => ({
    kind,
    count: [...touched].filter((key) => key.startsWith(`${kind}:`)).length,
  }))
  return counts
    .filter(({ count }) => count > 0)
    .map(({ kind, count }) => plural(count, kind))
    .join(' · ')
}
