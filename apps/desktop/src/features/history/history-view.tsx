import { SectionTitle } from '~/components/section'
import { useRef, type ReactNode } from 'react'
import { formatClockTime, formatFullDateTime } from '~/lib/format'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { MultiFileDiff, WorkerPoolContext } from '@pierre/diffs/react'
import { Undo2Icon, type LucideIcon } from 'lucide-react'
import { AgentIcon } from '~/components/agent-icon'
import {
  ConnectorsIcon,
  DashboardIcon,
  DataIcon,
  DocumentIcon,
  HistoryIcon,
  MetricsIcon,
  ModelIcon,
  SplitDiffIcon,
  UnifiedDiffIcon,
  WarningIcon,
} from '~/components/icons'
import { GroupLabel } from '~/components/group-label'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { ItemButton } from '~/components/ui/item'
import { PageHeader, PageHeaderLeading, PageHeaderTitle } from '~/components/ui/page-header'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  countByKind,
  groupByDay,
  KIND_FILTERS,
  kindsOf,
  type FileKind,
  type KindFilter,
} from '~/features/history/timeline'
import { diffQuery } from '~/features/history/diff-query'
import { countLineChanges } from '~/features/history/line-diff'
import { EntryValueChanges } from '~/features/history/entry-value-changes'
import { TurnCheckChangesBadge } from '~/features/value-changes/check-changes-badge'
import { SKELETON_DELAY_MS } from '~/features/dashboard/use-dashboard-switch'
import {
  DIFF_THEME,
  diffHighlighterStore,
  diffWorkerPool,
  warmDiffHighlighter,
} from '~/features/history/diff-workers'
import { historyStore, visibleHistory } from '~/features/history/history-store'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { cn } from '~/lib/cn'
import { useMount, useStore } from '~/lib/effect-store'
import { client, type FileDiff, type HistoryEntry } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { formatValue, plural, timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'
import { useAppearance } from '~/lib/use-appearance'

const KINDS: Record<FileKind, { icon: LucideIcon; label: string }> = {
  dashboard: { icon: DashboardIcon, label: 'Dashboards' },
  model: { icon: ModelIcon, label: 'Models' },
  metric: { icon: MetricsIcon, label: 'Metrics' },
  source: { icon: DataIcon, label: 'Sources' },
  connector: { icon: ConnectorsIcon, label: 'Connectors' },
  project: { icon: DocumentIcon, label: 'Project' },
}

const CHANGE_LABELS: Record<FileDiff['change'], string> = {
  added: 'Added',
  modified: 'Changed',
  deleted: 'Deleted',
}

const COLOURED_MAX_LINES = 10_000

function displayTitle(entry: HistoryEntry) {
  return entry.turnId === null ? entry.title : entry.title.replace(/^Agent: /, '')
}

function undoable(entry: HistoryEntry) {
  return !entry.undoneBy && !entry.undoes && entry.title !== 'Initial project'
}

function EntryGlyph({ entry }: { entry: HistoryEntry }) {
  const [kind] = kindsOf(entry)
  const Icon = entry.undoes ? Undo2Icon : KINDS[kind ?? 'project'].icon
  return (
    <span className="text-muted-foreground flex h-5 shrink-0 items-center">
      <Icon className="size-3.5" />
    </span>
  )
}

function isKindFilter(value: unknown): value is KindFilter {
  return value === 'all' || KIND_FILTERS.some((kind) => kind === value)
}

function KindTabs({
  counts,
  filter,
  onChange,
}: {
  counts: Record<KindFilter, number>
  filter: KindFilter
  onChange: (filter: KindFilter) => void
}) {
  return (
    <Tabs
      value={filter}
      onValueChange={(next) => {
        if (isKindFilter(next)) onChange(next)
      }}
    >
      <TabsList variant="bar" aria-label="Filter history by kind">
        <TabsTrigger value="all">
          All
          <TabCount>{counts.all}</TabCount>
        </TabsTrigger>
        {KIND_FILTERS.map((kind) => {
          const { icon: Icon, label } = KINDS[kind]
          return (
            <TabsTrigger key={kind} value={kind}>
              <Icon />
              {label}
              <TabCount>{counts[kind]}</TabCount>
            </TabsTrigger>
          )
        })}
      </TabsList>
    </Tabs>
  )
}

function TimelineRow({
  entry,
  selected,
  onSelect,
}: {
  entry: HistoryEntry
  selected: boolean
  onSelect: () => void
}) {
  const queryClient = useQueryClient()
  const prefetch = () => {
    void queryClient.prefetchQuery(diffQuery(entry.id))
    if (entry.turnId !== null) {
      const turnId = entry.turnId
      void queryClient.prefetchQuery({
        queryKey: queryKeys.valueChanges.turn(turnId),
        queryFn: () => client.turns.valueChanges(turnId),
      })
    }
  }
  return (
    <li>
      <ItemButton
        size="sm"
        selected={selected}
        aria-current={selected}
        className="flex-nowrap items-start"
        onClick={onSelect}
        onPointerEnter={prefetch}
        onFocus={prefetch}
      >
        <EntryGlyph entry={entry} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span
            className={cn(
              'truncate text-ui font-medium',
              entry.undoneBy && 'text-muted-foreground line-through',
            )}
          >
            {displayTitle(entry)}
          </span>
          <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
            {entry.turnId && <AgentIcon className="size-3 shrink-0" />}
            <span className="truncate">{entry.author}</span>
            <span aria-hidden className="text-faint-foreground">
              ·
            </span>
            <span className="shrink-0 tabular-nums">{formatClockTime(Date.parse(entry.at))}</span>
          </span>
        </span>
      </ItemButton>
    </li>
  )
}

function Timeline({
  entries,
  selectedId,
  onSelect,
  onShowAll,
}: {
  entries: HistoryEntry[]
  selectedId: string | undefined
  onSelect: (id: string) => void
  onShowAll?: () => void
}) {
  if (entries.length === 0) {
    return (
      <Empty size="sm" className="py-8">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyDescription>No changes of this kind yet.</EmptyDescription>
        </EmptyHeader>
        {onShowAll && (
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={onShowAll}>
              Show all changes
            </Button>
          </EmptyContent>
        )}
      </Empty>
    )
  }
  return (
    <div className="flex flex-col">
      {groupByDay(entries).map((day) => (
        <section key={day.label} className="flex flex-col gap-1">
          <div className="bg-background sticky top-0 z-(--z-sticky) px-2 pt-4 pb-2">
            <GroupLabel as="h3">{day.label}</GroupLabel>
          </div>
          <ol className="flex flex-col gap-0.5">
            {day.entries.map((entry) => (
              <TimelineRow
                key={entry.id}
                entry={entry}
                selected={entry.id === selectedId}
                onSelect={() => onSelect(entry.id)}
              />
            ))}
          </ol>
        </section>
      ))}
    </div>
  )
}

function lineCounts(file: FileDiff) {
  const { added, removed } = countLineChanges(file.before, file.after)
  return [added > 0 && `+${formatValue(added)}`, removed > 0 && `−${formatValue(removed)}`]
    .filter(Boolean)
    .join(' ')
}

function FileHeader({ file, bare, children }: { file: FileDiff; bare?: boolean; children: ReactNode }) {
  const { icon: Icon } = KINDS[file.kind]
  return (
    <PanelHeader border={bare ? 'none' : 'bottom'} className="flex-nowrap">
      <Icon className="text-muted-foreground size-3.5 shrink-0" />
      <span className="truncate font-mono text-xs">{file.path}</span>
      <Badge variant="outline">{CHANGE_LABELS[file.change]}</Badge>
      <span className="text-muted-foreground ms-auto shrink-0 text-xs tabular-nums">{children}</span>
    </PanelHeader>
  )
}

function FileChange({ file, split }: { file: FileDiff; split: boolean }) {
  const appearance = useAppearance()
  if (file.omitted !== null) {
    return (
      <Panel>
        <FileHeader file={file} bare>
          {file.omitted === 'binary' ? 'Not a text file' : 'Too large to show'}
        </FileHeader>
      </Panel>
    )
  }
  return (
    <Panel data-file-diff>
      <FileHeader file={file}>{lineCounts(file)}</FileHeader>
      <MultiFileDiff
        oldFile={{ name: file.path, contents: file.before ?? '' }}
        newFile={{ name: file.path, contents: file.after ?? '' }}
        options={{
          theme: DIFF_THEME,
          preferredHighlighter: 'highlights',
          // @pierre/diffs: themeType defaults to 'system', which follows the OS's color scheme.
          themeType: appearance,
          diffStyle: split ? 'split' : 'unified',
          overflow: 'wrap',
          lineDiffType: 'word-alt',
          hunkSeparators: 'line-info',
          tokenizeMaxLength: COLOURED_MAX_LINES,
          disableFileHeader: true,
        }}
      />
    </Panel>
  )
}

function MetaDot() {
  return (
    <span aria-hidden className="text-faint-foreground">
      ·
    </span>
  )
}

function ChangeDetail({
  entry,
  split,
  onToggleSplit,
  onOpenDashboard,
}: {
  entry: HistoryEntry
  split: boolean
  onToggleSplit: () => void
  onOpenDashboard: (id: string) => void
}) {
  const pane = useRef<HTMLDivElement>(null)
  const highlighterReady = useStore(diffHighlighterStore)
  const diff = useQuery({ ...diffQuery(entry.id), placeholderData: keepPreviousData })
  const waitingForDiff = diff.isPending || (!diff.error && !highlighterReady)
  const undo = useMutation({
    mutationFn: (id: string) => client.undo({ id }),
    onSuccess: () => toast({ title: 'Change undone', type: 'success' }),
    onError: (error) => reportError(error, 'undo the change'),
  })

  return (
    <div ref={pane} className="min-w-0 flex-1 overflow-y-auto">
      <header className="border-divider bg-background sticky top-0 z-(--z-sticky) flex items-start justify-between gap-4 border-b px-6 py-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <SectionTitle className={entry.undoneBy ? 'text-muted-foreground line-through' : undefined}>
            {displayTitle(entry)}
          </SectionTitle>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            {entry.turnId && (
              <Badge>
                <AgentIcon data-icon="inline-start" />
                Agent
              </Badge>
            )}
            {entry.undoneBy && <Badge variant="outline">Undone</Badge>}
            <span>{entry.author}</span>
            <MetaDot />
            <Tooltip>
              <TooltipTrigger render={<span>{timeAgo(entry.at, undefined, 'narrow')}</span>} />
              <TooltipContent>{formatFullDateTime(Date.parse(entry.at))}</TooltipContent>
            </Tooltip>
            <MetaDot />
            <span>{plural(entry.files.length, 'file')}</span>
            <MetaDot />
            <code className="font-mono">{entry.id.slice(0, 7)}</code>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label={split ? 'Show changes inline' : 'Show changes side by side'}
            tooltip={split ? 'Inline' : 'Side by side'}
            onClick={onToggleSplit}
          >
            {split ? <UnifiedDiffIcon /> : <SplitDiffIcon />}
          </Button>
          <TurnCheckChangesBadge turnId={entry.turnId} />
          {undoable(entry) && (
            <Button variant="outline" pending={undo.isPending} onClick={() => undo.mutate(entry.id)}>
              <Undo2Icon data-icon="inline-start" />
              Undo
            </Button>
          )}
        </div>
      </header>
      <div className="px-6 pt-6 empty:hidden">
        <EntryValueChanges entry={entry} onOpenDashboard={onOpenDashboard} />
      </div>
      <div
        key={diff.isPlaceholderData ? 'pending' : entry.id}
        ref={(node) => {
          if (node && !diff.isPlaceholderData) pane.current?.scrollTo({ top: 0 })
        }}
        className={cn(
          'flex flex-col gap-3 p-6 transition-opacity',
          diff.isPlaceholderData && 'opacity-50 delay-300',
        )}
      >
        {waitingForDiff && (
          <>
            <Skeleton className="h-40" />
            <Skeleton className="h-24" />
          </>
        )}
        {diff.error && (
          <Alert variant="destructive">
            <WarningIcon />
            <AlertDescription>Couldn't load this change: {diff.error.message}</AlertDescription>
          </Alert>
        )}
        {!waitingForDiff && diff.data?.length === 0 && (
          <Empty variant="bordered" size="sm">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <DocumentIcon />
              </EmptyMedia>
              <EmptyDescription>This change touched no project files.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {!waitingForDiff &&
          diff.data?.map((file) => <FileChange key={file.path} file={file} split={split} />)}
      </div>
    </div>
  )
}

const RAIL = 'border-divider w-72 shrink-0 overflow-y-auto border-r px-4 pb-3 lg:w-80'

function HistorySkeleton() {
  const show = useDelayedFlag(true, SKELETON_DELAY_MS)
  if (!show) return null
  return (
    <>
      <div aria-hidden className="border-divider flex items-center border-b px-6 py-3">
        <Skeleton className="h-7.5 w-80 max-w-full rounded-md" />
      </div>
      <div aria-hidden className="flex min-h-0 flex-1">
        <div className={cn(RAIL, 'flex flex-col gap-2 pt-4')}>
          <Skeleton className="h-4 w-16 rounded-sm" />
          <Skeleton className="h-12 rounded-md" />
          <Skeleton className="h-12 rounded-md" />
          <Skeleton className="h-12 rounded-md" />
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-3 p-6">
          <Skeleton className="h-5 w-72 rounded-sm" />
          <Skeleton className="h-40" />
          <Skeleton className="h-24" />
        </div>
      </div>
    </>
  )
}

export function HistoryView({ onOpenDashboard }: { onOpenDashboard: (id: string) => void }) {
  useMount(() => {
    void warmDiffHighlighter()
  })
  const history = useQuery({ queryKey: queryKeys.history.list, queryFn: client.history.list })
  const state = useStore(historyStore)
  const entries = history.data ?? []
  const { shown, selected } = visibleHistory(entries, state)

  let body
  if (history.isPending) {
    body = <HistorySkeleton />
  } else if (history.isError) {
    body = (
      <Empty variant="bordered" className="m-6">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <WarningIcon />
          </EmptyMedia>
          <EmptyTitle>Couldn't load history</EmptyTitle>
          <EmptyDescription>{history.error.message}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={() => void history.refetch()}>
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    )
  } else if (entries.length === 0) {
    body = (
      <Empty variant="bordered" className="m-6">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HistoryIcon />
          </EmptyMedia>
          <EmptyTitle>No changes yet</EmptyTitle>
          <EmptyDescription>Changes you or the agent make to the project show up here.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  } else {
    body = (
      <>
        <div className="border-divider flex items-center overflow-x-auto border-b px-6 py-3">
          <KindTabs counts={countByKind(entries)} filter={state.filter} onChange={historyStore.setFilter} />
        </div>
        <div className="flex min-h-0 flex-1">
          <nav aria-label="Changes" className={RAIL}>
            <Timeline
              entries={shown}
              selectedId={selected?.id}
              onSelect={historyStore.select}
              onShowAll={state.filter !== 'all' ? () => historyStore.setFilter('all') : undefined}
            />
          </nav>
          {selected && (
            <WorkerPoolContext.Provider value={diffWorkerPool()}>
              <ChangeDetail
                entry={selected}
                split={state.split}
                onToggleSplit={historyStore.toggleSplit}
                onOpenDashboard={onOpenDashboard}
              />
            </WorkerPoolContext.Provider>
          )}
        </div>
      </>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader>
        <PageHeaderLeading>
          <PageHeaderTitle>History</PageHeaderTitle>
        </PageHeaderLeading>
      </PageHeader>

      {body}
    </div>
  )
}
