import { ChevronRightIcon } from 'lucide-react'
import { DataIcon, ModelIcon } from '~/components/icons'
import type { ReactNode } from 'react'
import { Status } from '~/components/status'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Spinner } from '~/components/ui/spinner'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  failingWithoutTable,
  HEALTH_MARK,
  healthLine,
  isFailing,
  streamScript,
  tableHealth,
  staleLine,
  type FailingStream,
  type SourceStream,
  type StreamScript,
} from '~/features/data/database/stream-health'
import { syncingMarkOf } from '~/features/data/sources/syncing-mark'
import { LIST_ROW, OpenTableRow, RowMeta, TreeIcon } from '~/features/data/tables/table-row'
import {
  childDisplayParts,
  groupTableTree,
  tableTree,
  type TableTreeGroup,
  type TableTreeRow,
  type TreeRowKind,
} from '~/features/data/tables/table-tree'
import type { LiveProgress } from '~/hooks/use-sync-progress'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ConnectorSummary, SourceOverview } from '~/lib/engine'
import { cn } from '~/lib/cn'
import { formatValue, plural } from '~/lib/format'
import { createStore } from '~/lib/store'

type SourceTable = SourceOverview['tables'][number]

const DEEPER_INDENT_PX = 16

function createSubtableOpenStore() {
  return createStore(new Set<string>(), (read, publish) => ({
    toggle: (rootName: string) => {
      const next = new Set(read())
      if (next.has(rootName)) next.delete(rootName)
      else next.add(rootName)
      publish(next)
    },
  }))
}

function SubtableToggle({
  tableName,
  count,
  open,
  onToggle,
}: {
  tableName: string
  count: number
  open: boolean
  onToggle: () => void
}) {
  const verb = open ? 'Hide' : 'Show'
  return (
    <Button
      variant="ghost"
      size="xs"
      aria-expanded={open}
      aria-label={`${verb} ${count} sub-tables of ${tableName}`}
      onClick={onToggle}
    >
      <ChevronRightIcon
        data-icon="inline-start"
        className={cn('transition-transform', open && 'rotate-90')}
      />
      {plural(count, 'sub-table')}
    </Button>
  )
}

function FailingStatus({ health }: { health: FailingStream }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0" />}>
        <Status
          tone={health.health === 'needs_you' ? 'error' : 'warning'}
          label={HEALTH_MARK[health.health]}
        />
      </TooltipTrigger>
      <TooltipContent className="max-w-sm break-words">{healthLine(health)}</TooltipContent>
    </Tooltip>
  )
}

const READING_ROW = 'bg-info/6'

function LeadingMark({ reading, kind }: { reading: boolean; kind: TreeRowKind }) {
  if (reading) return <Spinner className="text-info-foreground size-3.5 shrink-0" />
  return <TreeIcon kind={kind} />
}

function ReadingMark({
  reading,
  partition,
  children,
}: {
  reading: boolean
  partition: LiveProgress['partition']
  children?: ReactNode
}) {
  if (!reading) return <RowMeta className="w-32">{children}</RowMeta>
  if (!partition) return <RowMeta className="text-info-foreground w-32">Syncing…</RowMeta>
  const { mark, title } = syncingMarkOf(partition)
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0" />}>
        <RowMeta className="text-info-foreground w-32">{mark}</RowMeta>
      </TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  )
}

function StreamHealthMark({
  health,
  script,
}: {
  health: SourceStream | undefined
  script: StreamScript | null
}) {
  if (health && isFailing(health)) return <FailingStatus health={health} />
  if (health?.health === 'off') return <Status tone="idle" label={HEALTH_MARK.off} />
  if (script?.broken) return <Status tone="error" label="Script problem" />
  return null
}

function ScriptMark({ script }: { script: StreamScript | null }) {
  if (!script) return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge variant="outline" mono>
            <ModelIcon />
            {script.file}
          </Badge>
        }
      />
      <TooltipContent className="max-w-sm break-words">{script.note}</TooltipContent>
    </Tooltip>
  )
}

function TableName({ row }: { row: Pick<TableTreeRow<SourceTable>, 'table' | 'quiet'> }) {
  const { name } = row.table
  return (
    <span className="truncate text-ui">
      {name.startsWith(row.quiet) ? name.slice(row.quiet.length) : name}
    </span>
  )
}

function ChildTableName({ sourceId, row }: { sourceId: string; row: TableTreeRow<SourceTable> }) {
  const { muted, main } = childDisplayParts(sourceId, row)
  return (
    <span className="truncate text-ui">
      {muted !== '' && <span className="text-muted-foreground">{muted}</span>}
      <span>{main}</span>
    </span>
  )
}

function ChildTableRow({
  source,
  row,
  reading,
  health,
  script,
  onOpenTable,
}: {
  source: SourceOverview
  row: TableTreeRow<SourceTable>
  reading: boolean
  health: SourceStream | undefined
  script: StreamScript | null
  onOpenTable: (table: string) => void
}) {
  const indentPx = Math.max(0, row.depth - 1) * DEEPER_INDENT_PX
  const ownScript = row.kind === 'child-table' ? null : script
  return (
    <OpenTableRow table={row.table.name} onOpen={onOpenTable} className={cn(reading && READING_ROW)}>
      <span aria-hidden className="w-3.5 shrink-0" style={{ marginRight: indentPx }} />
      <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
        <ChildTableName sourceId={source.id} row={row} />
        <ScriptMark script={ownScript} />
        {!reading && <StreamHealthMark health={health} script={ownScript} />}
      </span>
      <RowMeta className="w-24">{formatValue(row.table.rows)} rows</RowMeta>
    </OpenTableRow>
  )
}

function TableGroupRows({
  source,
  group,
  syncing,
  stream,
  partition,
  expanded,
  searchQuery,
  scriptOf,
  onToggle,
  onOpenTable,
}: {
  source: SourceOverview
  group: TableTreeGroup<SourceTable>
  syncing: boolean
  stream: string | undefined
  partition: LiveProgress['partition']
  expanded: boolean
  searchQuery: string
  scriptOf: (streamName: string | null) => StreamScript | null
  onToggle: () => void
  onOpenTable: (table: string) => void
}) {
  const isReading = (table: SourceTable) => stream !== undefined && table.stream === stream
  const shownHealth = (table: SourceTable) => {
    const health = tableHealth(source, table)
    return syncing && health && isFailing(health) ? undefined : health
  }
  const isFlagged = (table: SourceTable) => {
    const health = shownHealth(table)
    return health !== undefined && isFailing(health)
  }

  const root = group.root
  const rootReading = isReading(root.table)
  const count = group.children.length
  const childHasActivity = group.children.some((child) => isReading(child.table) || isFlagged(child.table))
  const childMatchesSearch =
    searchQuery !== '' && group.children.some((child) => child.table.name.toLowerCase().includes(searchQuery))
  const showChildren = count > 0 && (expanded || childHasActivity || childMatchesSearch)

  return (
    <div>
      <OpenTableRow table={root.table.name} onOpen={onOpenTable} className={cn(rootReading && READING_ROW)}>
        <LeadingMark reading={rootReading} kind={root.kind} />
        <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
          <TableName row={root} />
          {count > 0 && (
            <SubtableToggle
              tableName={root.table.name}
              count={count}
              open={showChildren}
              onToggle={onToggle}
            />
          )}
          <ScriptMark script={scriptOf(root.table.stream)} />
          {!rootReading && (
            <StreamHealthMark health={shownHealth(root.table)} script={scriptOf(root.table.stream)} />
          )}
        </span>
        <ReadingMark reading={rootReading} partition={partition}>
          {staleLine(root.table, source.lastRun?.startedAt)}
        </ReadingMark>
        <RowMeta className="w-24">{formatValue(root.table.rows)} rows</RowMeta>
      </OpenTableRow>

      {showChildren && (
        <div data-data-reveal className="relative">
          <span
            aria-hidden
            className="bg-divider pointer-events-none absolute top-0 bottom-3 left-5.5 w-px"
          />
          {group.children.map((child) => (
            <ChildTableRow
              key={child.table.name}
              source={source}
              row={child}
              reading={isReading(child.table)}
              health={shownHealth(child.table)}
              script={scriptOf(child.table.stream)}
              onOpenTable={onOpenTable}
            />
          ))}
        </div>
      )}
    </div>
  )
}

export function SourceTables({
  source,
  connector,
  syncing,
  stream,
  partition,
  searchQuery = '',
  onOpenTable,
}: {
  source: SourceOverview
  connector: ConnectorSummary | undefined
  syncing: boolean
  stream: string | undefined
  partition: LiveProgress['partition']
  searchQuery?: string
  onOpenTable: (table: string) => void
}) {
  const openStore = useLocalStore(createSubtableOpenStore)
  const openRoots = useStore(openStore)
  const reading = (table: SourceTable) => stream !== undefined && table.stream === stream
  const pending = stream !== undefined && !source.tables.some(reading)
  const missing = syncing ? [] : failingWithoutTable(source)
  const scriptOf = (streamName: string | null) => streamScript(connector?.streams ?? null, streamName)

  if (source.tables.length === 0 && !pending && missing.length === 0) {
    if (syncing) return null
    return (
      <Empty size="sm">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <DataIcon />
          </EmptyMedia>
          <EmptyTitle>No tables yet</EmptyTitle>
          <EmptyDescription>Sync this source to store its tables on this machine.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  const groups = groupTableTree(tableTree(source.id, source.tables, connector?.streams))

  return (
    <div className="divide-divider flex flex-col divide-y">
      {pending && (
        <div className={cn(LIST_ROW, READING_ROW)}>
          <LeadingMark reading kind="table" />
          <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
            <span className="truncate text-ui">{stream}</span>
          </span>
          <ReadingMark reading partition={partition} />
        </div>
      )}
      {missing.map((failing) => (
        <div key={failing.stream} className={LIST_ROW}>
          <TreeIcon kind="table" />
          <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
            <span className="truncate text-ui">{failing.stream}</span>
            <ScriptMark script={scriptOf(failing.stream)} />
            <StreamHealthMark health={failing} script={scriptOf(failing.stream)} />
          </span>
          <RowMeta className="w-32">No table yet</RowMeta>
        </div>
      ))}
      {groups.map((group) => (
        <TableGroupRows
          key={group.root.table.name}
          source={source}
          group={group}
          syncing={syncing}
          stream={stream}
          partition={partition}
          expanded={openRoots.has(group.root.table.name)}
          searchQuery={searchQuery}
          scriptOf={scriptOf}
          onToggle={() => openStore.toggle(group.root.table.name)}
          onOpenTable={onOpenTable}
        />
      ))}
    </div>
  )
}
