import { useDeferredValue, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  SearchIcon,
  XIcon,
} from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { FOCUS_RING } from '~/components/ui/focus'
import { POPUP_SURFACE } from '~/components/ui/surface'
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from '~/components/ui/input-group'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '~/components/ui/table'
import { toast } from '~/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { tableCellMatchesFilter, type ChartPick } from '~/features/dashboard/drill/drill-actions'
import { heatLevel } from '~/features/dashboard/widgets/cells'
import { CHANGE_TONE } from '~/features/dashboard/widgets/change-badge'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { heatStyle } from '~/features/dashboard/widgets/pivot-widget'
import {
  barLevel,
  canSearchTable,
  cellTone,
  filterTableRows,
  isEmptyCell,
  isHttpUrl,
  sortRows,
  tableCellText,
  tableColumns,
  tablePage,
  tableTotalText,
  tableTotals,
  totalsLabelColumn,
  type TableColumn,
  type TablePage,
  type TableSort,
  type TableTotalCell,
  type TableTotalKind,
} from '~/features/dashboard/widgets/table'
import { TableSparkline } from '~/features/dashboard/widgets/table-sparkline-cell'
import { createTableScrollStore } from '~/features/dashboard/widgets/table-scroll-store'
import {
  createTableWidgetStore,
  resolveTableState,
  type TableWidgetStore,
} from '~/features/dashboard/widgets/table-widget-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { CellTone, DashboardFilter, FilterCapabilities, WidgetDef } from '~/lib/engine'
import { cn } from '~/lib/cn'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

const BAR_STRENGTH = 35

function BarCell({ level, children }: { level: number | null; children: ReactNode }) {
  return (
    <div className="relative">
      {level !== null && (
        <div
          aria-hidden
          className="absolute inset-y-0 left-0 rounded-xs"
          style={{
            width: `${level * 100}%`,
            background: `color-mix(in oklch, var(--chart-1) ${BAR_STRENGTH}%, transparent)`,
          }}
        />
      )}
      <span className="relative">{children}</span>
    </div>
  )
}

const NUMBER_CELL = 'text-right font-mono tabular-nums'

const TONE_CLASS: Record<CellTone, string> = {
  good: CHANGE_TONE.good,
  bad: CHANGE_TONE.bad,
  warning: 'bg-warning/10 text-warning-foreground',
}

function SortIndicator({ sort, rank, multi }: { sort: TableSort | null; rank: number; multi: boolean }) {
  if (sort === null) {
    return (
      <ChevronsUpDownIcon className="text-faint-foreground size-3 opacity-0 transition-opacity group-hover/sort:opacity-100" />
    )
  }
  const Arrow = sort.direction === 'asc' ? ArrowUpIcon : ArrowDownIcon
  return (
    <span className="inline-flex items-center gap-0.5">
      <Arrow className="text-foreground size-3" />
      {multi && <span className="text-muted-foreground text-2xs tabular-nums">{rank}</span>}
    </span>
  )
}

function SortHeader({
  column,
  sorts,
  onSort,
}: {
  column: TableColumn
  sorts: readonly TableSort[]
  onSort: (multi: boolean) => void
}) {
  const index = sorts.findIndex((item) => item.column === column.name)
  const sort = sorts[index] ?? null
  const direction = sort?.direction === 'asc' ? 'ascending' : 'descending'
  return (
    <TableHead
      className={cn(column.kind === 'number' && 'text-right')}
      aria-sort={sort === null ? undefined : direction}
    >
      <Button
        type="button"
        variant="plain"
        size="inline"
        onClick={(event) => onSort(event.shiftKey)}
        className={cn('group/sort', column.kind === 'number' && 'flex-row-reverse')}
      >
        {column.label}
        <SortIndicator sort={sort} rank={index + 1} multi={sorts.length > 1} />
      </Button>
    </TableHead>
  )
}

function TableSearchBar({
  query,
  matched,
  total,
  onChange,
  onClose,
}: {
  query: string
  matched: number
  total: number
  onChange: (value: string) => void
  onClose: () => void
}) {
  return (
    <InputGroup data-table-search="" variant="flush" className="mb-2 shrink-0">
      <InputGroupAddon>
        <SearchIcon />
      </InputGroupAddon>
      <InputGroupInput
        type="text"
        autoFocus
        value={query}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          onClose()
        }}
        placeholder="Search rows…"
        aria-label="Search rows"
      />
      <InputGroupAddon align="inline-end" className="gap-2">
        <InputGroupText className="text-xs tabular-nums">
          {matched} of {total}
        </InputGroupText>
        <InputGroupButton size="icon-xs" onClick={onClose} aria-label="Close search" tooltip="Close search">
          <XIcon />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  )
}

function Pager({ page, total, onPage }: { page: TablePage; total: number; onPage: (page: number) => void }) {
  return (
    <div className="text-muted-foreground border-divider flex shrink-0 items-center justify-end gap-1 border-t pt-2 text-xs tabular-nums">
      <span className="mr-1">
        {page.from + 1}–{page.to} of {total}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Previous page"
        tooltip="Previous page"
        disabled={page.page === 1}
        onClick={() => onPage(page.page - 1)}
      >
        <ChevronLeftIcon />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Next page"
        tooltip="Next page"
        disabled={page.page === page.pages}
        onClick={() => onPage(page.page + 1)}
      >
        <ChevronRightIcon />
      </Button>
    </div>
  )
}

function copyCellValue(text: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast({ title: 'Copied', type: 'success' }),
    () => toast({ title: "Couldn't copy to the clipboard", type: 'error' }),
  )
}

function cellContent(
  column: TableColumn,
  value: unknown,
  formatted: string,
  url: string | null,
  currency: string | undefined,
): ReactNode {
  if (isEmptyCell(value)) return <span className="text-muted-foreground">—</span>
  if (column.style === 'sparkline') {
    return <TableSparkline value={value} print={column.print} currency={currency} />
  }
  if (url !== null) {
    return (
      <Tooltip type="label" truncatedOnly>
        <TooltipTrigger
          render={
            <a
              href={url}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => event.stopPropagation()}
              className="text-foreground decoration-faint-foreground block max-w-md truncate underline underline-offset-2 hover:decoration-foreground"
            >
              {url}
            </a>
          }
        />
        <TooltipContent align="start" className="wrap-anywhere whitespace-normal">
          {url}
        </TooltipContent>
      </Tooltip>
    )
  }
  if (column.style === 'bar') return <BarCell level={barLevel(value, column.range)}>{formatted}</BarCell>
  if (column.kind !== 'number') {
    return (
      <Tooltip type="label" truncatedOnly>
        <TooltipTrigger render={<span className="block max-w-md truncate" />}>{formatted}</TooltipTrigger>
        <TooltipContent align="start" className="wrap-anywhere whitespace-normal">
          {formatted}
        </TooltipContent>
      </Tooltip>
    )
  }
  return formatted
}

function cellClassName(
  column: TableColumn,
  matchedTone: CellTone | null,
  interactive: boolean,
  filterable: boolean,
) {
  return cn(
    column.kind === 'number' && NUMBER_CELL,
    matchedTone !== null && TONE_CLASS[matchedTone],
    interactive && 'cursor-pointer',
    interactive && filterable && 'decoration-faint-foreground underline-offset-2 hover:underline',
  )
}

function TableDataCell({
  column,
  value,
  currency,
  filterable,
  inEditor,
  onPick,
}: {
  column: TableColumn
  value: unknown
  currency: string | undefined
  filterable: boolean
  inEditor: boolean
  onPick?: (pick: ChartPick) => void
}) {
  const url = isHttpUrl(value) ? value.trim() : null
  const formatted = tableCellText(column, value, currency)
  const matchedTone = cellTone(value, column.rules)
  const interactive = !inEditor && !isEmptyCell(value) && url === null

  function handleClick(event: MouseEvent) {
    if (filterable && onPick) {
      onPick({
        x: { column: column.name, value },
        anchor: { x: event.clientX, y: event.clientY },
        direct: event.metaKey || event.ctrlKey,
      })
      return
    }
    copyCellValue(formatted)
  }

  return (
    <TableCell
      className={cellClassName(column, matchedTone, interactive, filterable)}
      style={column.style === 'heat' ? heatStyle(heatLevel(value, column.range)) : undefined}
      onClick={interactive ? handleClick : undefined}
    >
      {cellContent(column, value, formatted, url, currency)}
    </TableCell>
  )
}

function TableRowsBody({
  rows,
  columns,
  pageFrom,
  currency,
  filters,
  filterCapabilities,
  inEditor,
  onPick,
}: {
  rows: readonly Record<string, unknown>[]
  columns: readonly TableColumn[]
  pageFrom: number
  currency: string | undefined
  filters: DashboardFilter[]
  filterCapabilities?: FilterCapabilities
  inEditor: boolean
  onPick?: (pick: ChartPick) => void
}) {
  if (rows.length === 0) {
    return (
      <TableBody>
        <TableRow>
          <TableCell colSpan={columns.length}>
            <Empty size="sm">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <SearchIcon />
                </EmptyMedia>
                <EmptyTitle>No matching rows</EmptyTitle>
              </EmptyHeader>
            </Empty>
          </TableCell>
        </TableRow>
      </TableBody>
    )
  }
  return (
    <TableBody>
      {rows.map((row, i) => (
        <TableRow key={pageFrom + i}>
          {columns.map((column) => (
            <TableDataCell
              key={column.name}
              column={column}
              value={row[column.name]}
              currency={currency}
              filterable={
                Boolean(onPick) &&
                tableCellMatchesFilter(column.name, row[column.name], filters, filterCapabilities)
              }
              inEditor={inEditor}
              onPick={onPick}
            />
          ))}
        </TableRow>
      ))}
    </TableBody>
  )
}

const TOTAL_KIND_LABEL: Record<TableTotalKind, string> = {
  sum: '',
  avg: 'Avg',
  min: 'Min',
  max: 'Max',
  count: 'Count',
}

function TotalFooterCell({
  column,
  total,
  isLabelColumn,
  currency,
}: {
  column: TableColumn
  total: TableTotalCell | null
  isLabelColumn: boolean
  currency: string | undefined
}) {
  if (total === null) {
    return (
      <TableCell className={cn(column.kind === 'number' && NUMBER_CELL)}>
        {isLabelColumn ? 'Total' : ''}
      </TableCell>
    )
  }
  const formatted = tableTotalText(column, total, currency)
  const prefix = TOTAL_KIND_LABEL[total.kind]
  return (
    <TableCell className={cn(column.kind === 'number' && NUMBER_CELL)}>
      {prefix === '' ? (
        formatted
      ) : (
        <span className="inline-flex items-baseline justify-end gap-1.5">
          <span className="text-muted-foreground font-sans text-2xs font-normal">{prefix}</span>
          <span>{formatted}</span>
        </span>
      )}
    </TableCell>
  )
}

function TableTotalsFooter({
  columns,
  totals,
  currency,
}: {
  columns: readonly TableColumn[]
  totals: readonly (TableTotalCell | null)[]
  currency: string | undefined
}) {
  const labelColumn = totalsLabelColumn(totals)
  return (
    <TableFooter className="bg-card sticky bottom-0 z-10">
      <TableRow>
        {columns.map((column, c) => (
          <TotalFooterCell
            key={column.name}
            column={column}
            total={totals[c] ?? null}
            isLabelColumn={c === labelColumn}
            currency={currency}
          />
        ))}
      </TableRow>
    </TableFooter>
  )
}

interface TableWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  filters?: DashboardFilter[]
  filterCapabilities?: FilterCapabilities
  onPick?: (pick: ChartPick) => void
  inEditor?: boolean
  tableStore?: TableWidgetStore
}

export function TableWidget(props: TableWidgetProps) {
  if (props.tableStore) return <TableCard {...props} />
  const start = props.widget.sort
  return <TableCard key={start ? `${start.column}:${start.direction}` : ''} {...props} />
}

function isSearchShortcut(event: KeyboardEvent<HTMLDivElement>): boolean {
  return (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f'
}

function TableScrollShadows({ hasFooter }: { hasFooter: boolean }) {
  const bottom = hasFooter ? 'bottom-9' : 'bottom-0'
  return (
    <>
      <div
        aria-hidden
        className="table-scroll-shadow-top pointer-events-none absolute inset-x-0 top-9 z-10 h-3"
      />
      <div
        aria-hidden
        className={cn('table-scroll-shadow-bottom pointer-events-none absolute inset-x-0 z-10 h-3', bottom)}
      />
      <div
        aria-hidden
        className={cn('table-scroll-shadow-left pointer-events-none absolute top-9 left-0 z-20 w-3', bottom)}
      />
      <div
        aria-hidden
        className={cn(
          'table-scroll-shadow-right pointer-events-none absolute top-9 right-0 z-20 w-3',
          bottom,
        )}
      />
    </>
  )
}

function TableScrollNudge({ side, onClick }: { side: 'left' | 'right'; onClick: () => void }) {
  const label = side === 'left' ? 'Scroll left' : 'Scroll right'
  return (
    <div
      className={cn(
        POPUP_SURFACE,
        'absolute top-1/2 z-20 -translate-y-1/2 opacity-0 transition-opacity group-hover/table-scroll:opacity-100 has-[:focus-visible]:opacity-100',
        side === 'left' ? 'left-2' : 'right-2',
      )}
    >
      <Button variant="ghost" size="icon-sm" aria-label={label} tooltip={label} onClick={onClick}>
        {side === 'left' ? <ChevronLeftIcon /> : <ChevronRightIcon />}
      </Button>
    </div>
  )
}

function TableCard({
  widget,
  result,
  currency,
  filters = [],
  filterCapabilities,
  onPick,
  inEditor = false,
  tableStore,
}: TableWidgetProps) {
  const ownStore = useLocalStore(() => createTableWidgetStore(widget.sort ?? null))
  const store = tableStore ?? ownStore
  const scrollStore = useLocalStore(createTableScrollStore)
  const scrollNudges = useStore(scrollStore)
  const { sorts, pageNumber, searchOpen, searchQuery } = resolveTableState(
    useStore(store),
    widget.sort ?? null,
  )
  const deferredQuery = useDeferredValue(searchQuery)
  if (result.rows.length === 0) return <WidgetEmpty />

  const columns = tableColumns(widget, result)
  const searchable = !inEditor && canSearchTable(result.rows.length)
  const filtered = filterTableRows(
    result.rows,
    columns,
    searchable && searchOpen ? deferredQuery : '',
    currency,
  )
  const totals = widget.totals ? tableTotals({ ...result, rows: filtered }, columns) : null
  const sorted = sortRows(filtered, sorts)
  const page = tablePage(sorted.length, pageNumber, widget.pageSize)
  const rows = sorted.slice(page.from, page.to)
  const hasFooter = totals !== null && rows.length > 0

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!searchable || !isSearchShortcut(event)) return
    event.preventDefault()
    store.openSearch()
  }

  return (
    <div
      role="grid"
      aria-label={widget.title}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className={cn('flex h-full flex-col', FOCUS_RING)}
    >
      {searchable && searchOpen && (
        <TableSearchBar
          query={searchQuery}
          matched={filtered.length}
          total={result.rows.length}
          onChange={store.setSearchQuery}
          onClose={store.closeSearch}
        />
      )}
      {/* CSS: a sticky header and footer stick within their nearest scrolling ancestor, so the table's own container scrolls. */}
      <div
        ref={scrollStore.observe}
        className="group/table-scroll relative isolate min-h-0 flex-1 [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto"
      >
        <Table>
          <TableHeader className="bg-card sticky top-0 z-10">
            <TableRow>
              {columns.map((column) => (
                <SortHeader
                  key={column.name}
                  column={column}
                  sorts={sorts}
                  onSort={(multi) => store.sortBy(column, multi, widget.sort ?? null)}
                />
              ))}
            </TableRow>
          </TableHeader>
          <TableRowsBody
            rows={rows}
            columns={columns}
            pageFrom={page.from}
            currency={currency}
            filters={filters}
            filterCapabilities={filterCapabilities}
            inEditor={inEditor}
            onPick={onPick}
          />
          {hasFooter && <TableTotalsFooter columns={columns} totals={totals} currency={currency} />}
        </Table>
        <TableScrollShadows hasFooter={hasFooter} />
        {scrollNudges.left && <TableScrollNudge side="left" onClick={() => scrollStore.nudgeX(-1)} />}
        {scrollNudges.right && <TableScrollNudge side="right" onClick={() => scrollStore.nudgeX(1)} />}
      </div>
      {page.pages > 1 && <Pager page={page} total={sorted.length} onPage={store.setPage} />}
    </div>
  )
}
