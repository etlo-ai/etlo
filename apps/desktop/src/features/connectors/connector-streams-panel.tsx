import { ChevronRightIcon, LayersIcon } from 'lucide-react'
import { ModelIcon, TableIcon } from '~/components/icons'
import { SearchField } from '~/components/search-field'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '~/components/ui/dialog'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { ItemRow } from '~/components/ui/item'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  createStreamChildrenStore,
  createStreamTableDialogStore,
  filterStreamColumns,
} from '~/features/connectors/connectors-workbench-store'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type {
  ConnectorDetail,
  ConnectorSummary,
  StreamChildTableDetail,
  StreamColumnDetail,
  StreamTableDetail,
} from '~/lib/engine'
import { formatColumnType, formatValue, plural } from '~/lib/format'

type StreamSummary = NonNullable<ConnectorSummary['streams']>[number]

const FILTER_THRESHOLD = 10
const EMPTY_DETAILS: StreamTableDetail = { columns: [], childTables: [], cursorColumn: null }

interface InspectedTable {
  name: string
  description: string
  columns: readonly StreamColumnDetail[]
}

function inspectStream(stream: StreamSummary, details: StreamTableDetail | undefined): InspectedTable {
  const sync = stream.syncMode === 'incremental' ? 'Incremental stream' : 'Snapshot stream'
  return {
    name: stream.name,
    description: stream.parent ? `${sync} via ${stream.parent}` : sync,
    columns: details?.columns ?? [],
  }
}

function findInspectedTable(
  tableName: string | null,
  streams: readonly StreamSummary[],
  streamDetails: ConnectorDetail['streamDetails'] | undefined,
): InspectedTable | null {
  if (tableName === null) return null
  for (const stream of streams) {
    const details = streamDetails?.[stream.name]
    if (stream.name === tableName) return inspectStream(stream, details)
    const child = details?.childTables.find((candidate) => candidate.name === tableName)
    if (child) {
      return {
        name: child.name,
        description: `Child table of ${stream.name}`,
        columns: child.columns,
      }
    }
  }
  return null
}

function DescriptionCell({ description }: { description: string | null }) {
  if (!description) {
    return <span className="text-faint-foreground min-w-0 flex-1 truncate text-xs">—</span>
  }
  return (
    <Tooltip truncatedOnly>
      <TooltipTrigger render={<span className="text-muted-foreground min-w-0 flex-1 truncate text-xs" />}>
        {description}
      </TooltipTrigger>
      <TooltipContent align="start">{description}</TooltipContent>
    </Tooltip>
  )
}

function ColumnDialogRow({
  column,
  hasDescriptions,
}: {
  column: StreamColumnDetail
  hasDescriptions: boolean
}) {
  return (
    <div className="hover:bg-subtle flex min-h-9 items-center gap-4 px-4 py-2">
      <div
        className={cn('flex h-5 min-w-0 items-center gap-1.5', hasDescriptions ? 'w-48 shrink-0' : 'flex-1')}
      >
        <span className="text-foreground truncate text-ui">{column.name}</span>
        {column.role && (
          <Badge variant="outline" mono>
            {column.role}
          </Badge>
        )}
      </div>
      {hasDescriptions && <DescriptionCell description={column.description} />}
      <span className="text-muted-foreground w-24 shrink-0 text-right font-mono text-xs">
        {formatColumnType(column.type)}
      </span>
    </div>
  )
}

function ColumnsDialogBody({
  columns,
  visible,
  filter,
  loading,
  hasDescriptions,
}: {
  columns: readonly StreamColumnDetail[]
  visible: readonly StreamColumnDetail[]
  filter: string
  loading: boolean
  hasDescriptions: boolean
}) {
  if (loading && columns.length === 0) {
    return (
      <Panel>
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-6 rounded-sm" />
          <Skeleton className="h-6 w-3/4 rounded-sm" />
        </div>
      </Panel>
    )
  }

  if (columns.length === 0) {
    return (
      <Panel>
        <p className="text-muted-foreground px-4 py-8 text-center text-xs">
          Columns are discovered dynamically when this stream syncs.
        </p>
      </Panel>
    )
  }

  if (visible.length === 0) {
    return (
      <Panel>
        <p className="text-muted-foreground px-4 py-8 text-center text-xs">No columns matching “{filter}”.</p>
      </Panel>
    )
  }

  const filtered = filter.trim() !== ''
  const countLabel = filtered ? `${visible.length} of ${columns.length}` : formatValue(columns.length)

  return (
    <Panel className="min-h-0 flex-1">
      <PanelHeader className="text-muted-foreground shrink-0 gap-4 text-xs font-medium">
        <span className={cn('min-w-0', hasDescriptions ? 'w-48 shrink-0' : 'flex-1')}>
          Column
          <span className="text-faint-foreground ms-1.5 font-normal tabular-nums">{countLabel}</span>
        </span>
        {hasDescriptions && <span className="min-w-0 flex-1">Description</span>}
        <span className="w-24 shrink-0 text-right">Type</span>
      </PanelHeader>
      <div className="divide-divider min-h-0 flex-1 divide-y overflow-y-auto">
        {visible.map((column) => (
          <ColumnDialogRow key={column.name} column={column} hasDescriptions={hasDescriptions} />
        ))}
      </div>
    </Panel>
  )
}

function StreamColumnsDialog({
  table,
  loading,
  filter,
  onClose,
  onFilterChange,
}: {
  table: InspectedTable | null
  loading: boolean
  filter: string
  onClose: () => void
  onFilterChange: (next: string) => void
}) {
  const columns = table?.columns ?? []
  const visible = filterStreamColumns(columns, filter)
  const hasDescriptions = columns.some((column) => column.description !== null)

  return (
    <Dialog open={table !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg" className="flex max-h-[min(36rem,calc(100dvh-4rem))] flex-col">
        {table && (
          <>
            <DialogHeader className="pr-8">
              <div className="flex min-w-0 items-center gap-2">
                <TableIcon className="text-muted-foreground size-3.5 shrink-0" />
                <DialogTitle className="truncate">{table.name}</DialogTitle>
              </div>
              <DialogDescription className="text-xs">{table.description}</DialogDescription>
            </DialogHeader>

            {columns.length > FILTER_THRESHOLD && (
              <SearchField
                className="w-full"
                aria-label={`Filter columns in ${table.name}`}
                placeholder="Search columns…"
                value={filter}
                onValueChange={onFilterChange}
              />
            )}

            <ColumnsDialogBody
              columns={columns}
              visible={visible}
              filter={filter}
              loading={loading}
              hasDescriptions={hasDescriptions}
            />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function ColumnsCount({ count }: { count: number }) {
  return (
    <span
      className={cn(
        'w-24 shrink-0 text-right text-xs tabular-nums',
        count > 0 ? 'text-muted-foreground' : 'text-faint-foreground',
      )}
    >
      {count > 0 ? formatValue(count) : 'Dynamic'}
    </span>
  )
}

function ChildTablesToggle({
  streamName,
  count,
  open,
  onToggle,
}: {
  streamName: string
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
      aria-label={`${verb} ${plural(count, 'child table')} of ${streamName}`}
      onClick={onToggle}
    >
      <ChevronRightIcon
        data-icon="inline-start"
        className={cn('transition-transform', open && 'rotate-90')}
      />
      {plural(count, 'child table')}
    </Button>
  )
}

function ChildTableLabel({ streamName, name }: { streamName: string; name: string }) {
  const prefix = `${streamName}_`
  if (!name.startsWith(prefix)) return <span className="truncate text-ui">{name}</span>
  return (
    <span className="truncate text-ui">
      <span className="text-muted-foreground">{prefix}</span>
      <span>{name.slice(prefix.length)}</span>
    </span>
  )
}

function ChildTableRow({
  streamName,
  child,
  onInspect,
}: {
  streamName: string
  child: StreamChildTableDetail
  onInspect: (tableName: string) => void
}) {
  return (
    <ItemRow flush aria-label={`Inspect columns of ${child.name}`} onClick={() => onInspect(child.name)}>
      <span aria-hidden className="w-3.5 shrink-0" />
      <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
        <ChildTableLabel streamName={streamName} name={child.name} />
      </span>
      <span className="w-24 shrink-0" />
      <span className="hidden w-32 shrink-0 sm:block" />
      <ColumnsCount count={child.columns.length} />
    </ItemRow>
  )
}

function StreamPrimaryKey({ keys }: { keys: readonly string[] }) {
  const primaryKey = keys.join(', ')
  return (
    <span
      className={cn(
        'hidden w-32 shrink-0 truncate text-xs sm:block',
        primaryKey ? 'text-muted-foreground' : 'text-faint-foreground',
      )}
    >
      {primaryKey || '—'}
    </span>
  )
}

function StreamTitle({
  stream,
  childCount,
  childrenOpen,
  onToggleChildren,
}: {
  stream: StreamSummary
  childCount: number
  childrenOpen: boolean
  onToggleChildren: () => void
}) {
  return (
    <span className="flex h-5 min-w-0 flex-1 items-baseline-last gap-2">
      <span className="truncate text-ui">{stream.name}</span>
      {childCount > 0 && (
        <ChildTablesToggle
          streamName={stream.name}
          count={childCount}
          open={childrenOpen}
          onToggle={onToggleChildren}
        />
      )}
      {stream.script && (
        <Badge variant="outline" mono>
          <ModelIcon />
          {stream.script}
        </Badge>
      )}
      {stream.parent && (
        <span className="text-muted-foreground hidden truncate text-xs lg:inline">via {stream.parent}</span>
      )}
    </span>
  )
}

function StreamGroupRows({
  stream,
  details,
  childrenOpen,
  onToggleChildren,
  onInspect,
}: {
  stream: StreamSummary
  details: StreamTableDetail | undefined
  childrenOpen: boolean
  onToggleChildren: () => void
  onInspect: (tableName: string) => void
}) {
  const resolved = details ?? EMPTY_DETAILS
  const columnCount = details ? resolved.columns.length : stream.columns
  const showChildren = resolved.childTables.length > 0 && childrenOpen

  return (
    <div>
      <ItemRow flush aria-label={`Inspect columns of ${stream.name}`} onClick={() => onInspect(stream.name)}>
        <TableIcon className="text-muted-foreground size-3.5 shrink-0" />
        <StreamTitle
          stream={stream}
          childCount={resolved.childTables.length}
          childrenOpen={showChildren}
          onToggleChildren={onToggleChildren}
        />
        <span className="text-muted-foreground w-24 shrink-0 text-xs whitespace-nowrap">
          {stream.syncMode === 'incremental' ? 'Incremental' : 'Snapshot'}
        </span>
        <StreamPrimaryKey keys={stream.primaryKey} />
        <ColumnsCount count={columnCount} />
      </ItemRow>

      {showChildren && (
        <div data-data-reveal className="relative">
          <span
            aria-hidden
            className="bg-divider pointer-events-none absolute top-0 bottom-3 left-5.5 w-px"
          />
          {resolved.childTables.map((child) => (
            <ChildTableRow key={child.name} streamName={stream.name} child={child} onInspect={onInspect} />
          ))}
        </div>
      )}
    </div>
  )
}

export function ConnectorStreamsPanel({
  connector,
  streamDetails,
  loading,
}: {
  connector: ConnectorSummary
  streamDetails: ConnectorDetail['streamDetails'] | undefined
  loading: boolean
}) {
  const openStore = useLocalStore(createStreamChildrenStore)
  const openStreams = useStore(openStore)
  const dialogStore = useLocalStore(createStreamTableDialogStore)
  const dialog = useStore(dialogStore)
  const streams = connector.streams ?? []

  if (streams.length === 0) {
    return (
      <Empty variant="bordered" className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <LayersIcon />
          </EmptyMedia>
          <EmptyTitle>No streams declared</EmptyTitle>
          <EmptyDescription>
            {connector.origin === 'builtin'
              ? 'Tables are discovered when you add a source using this connector.'
              : 'Declare streams in connector.json to pull records into DuckDB.'}
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  const inspected = findInspectedTable(dialog.selectedTable, streams, streamDetails)

  return (
    <>
      <Panel>
        <PanelHeader className="text-muted-foreground gap-3 text-xs font-medium">
          <span className="min-w-0 flex-1">Stream</span>
          <span className="w-24 shrink-0">Sync</span>
          <span className="hidden w-32 shrink-0 sm:block">Primary key</span>
          <span className="w-24 shrink-0 text-right">Columns</span>
        </PanelHeader>
        <div className="divide-divider flex flex-col divide-y">
          {streams.map((stream) => (
            <StreamGroupRows
              key={stream.name}
              stream={stream}
              details={streamDetails?.[stream.name]}
              childrenOpen={openStreams.has(stream.name)}
              onToggleChildren={() => openStore.toggle(stream.name)}
              onInspect={dialogStore.open}
            />
          ))}
        </div>
      </Panel>

      <StreamColumnsDialog
        table={inspected}
        loading={loading}
        filter={dialog.filter}
        onClose={dialogStore.close}
        onFilterChange={dialogStore.setFilter}
      />
    </>
  )
}
