import type { ReactNode } from 'react'
import {
  columnResizingFeature,
  columnSizingFeature,
  columnVisibilityFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
} from '@tanstack/react-table'
import { DataSettingsIcon, RowsIcon, WarningIcon } from '~/components/icons'
import { ColumnHeader, type GridColumn } from '~/components/data-grid/column-header'
import { columnSizes, columnsSignature } from '~/components/data-grid/column-widths-reducer'
import {
  columnWidthsStore,
  createScrollerWidthStore,
  resizedWidthsFor,
} from '~/components/data-grid/column-widths-store'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Skeleton } from '~/components/ui/skeleton'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import type { ReadableStore } from '~/lib/store'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import type { ColumnFilter, SortSpec } from '~/lib/engine'
import {
  bytesLabel,
  cellText,
  decimalScale,
  formatDate,
  formatNumber,
  formatPoints,
  formatValue,
} from '~/lib/format'
import { cn } from '~/lib/cn'

type Row = Record<string, unknown>

const NOTE_GAP_SPACES = '   '

function numberText(value: unknown, column: GridColumn) {
  if (typeof value === 'number' && column.points) return formatPoints(value)
  if (typeof value === 'number' && column.signed && column.print) {
    const sign = value > 0 ? '+' : value < 0 ? '-' : ''
    return `${sign}${formatValue(Math.abs(value), column.print)}`
  }
  return column.print ? formatValue(value, column.print) : formatNumber(value, decimalScale(column.type))
}

function deltaToneClass(value: unknown, column: GridColumn): string | undefined {
  if (!column.deltaTone) return undefined
  if (typeof value !== 'number' || value === 0) return 'text-muted-foreground'
  const good = value > 0 === (column.deltaTone === 'higher_good')
  return good ? 'text-success-foreground' : 'text-destructive-foreground'
}

function emptyCell(column: GridColumn) {
  if (column.emptyText !== undefined) return <span className="text-muted-foreground">{column.emptyText}</span>
  return <span className="text-faint-foreground font-mono text-2xs italic">null</span>
}

function CellValue({ value, column, note }: { value: unknown; column: GridColumn; note: string | null }) {
  const rendered = rawCellValue(value, column)
  if (!note) return rendered
  return (
    <span className="flex items-center justify-between gap-3">
      <span data-slot="cell-note" className="text-muted-foreground shrink-0 font-mono text-2xs">
        {note}
      </span>
      <span className="truncate">{rendered}</span>
    </span>
  )
}

function rawCellValue(value: unknown, column: GridColumn) {
  const { kind, type } = column
  if (value === null || value === undefined) return emptyCell(column)
  if (typeof value === 'object') {
    return <span className="text-muted-foreground font-mono text-2xs">{JSON.stringify(value)}</span>
  }
  switch (kind) {
    case 'number':
      return numberText(value, column)
    case 'boolean':
      return value ? (
        <Badge variant="success" mono>
          true
        </Badge>
      ) : (
        <Badge variant="outline" mono>
          false
        </Badge>
      )
    case 'date':
    case 'timestamp':
      return typeof value === 'string' ? formatDate(value, kind === 'timestamp') : String(value)
    case 'other':
      return type === 'BLOB' && typeof value === 'string' ? bytesLabel(value) : String(value)
    case 'string':
    default:
      return String(value)
  }
}

const MAX_FIT_WIDTH = 360
const MEASURED_CHARS = 80
const MAY_BE_CUT_OFF_PAST_CHARS = 24
const HEADER_CHROME = 92
const CELL_PADDING = 28

let measurer: CanvasRenderingContext2D | null | undefined
let lastMeasurerFont = ''

interface CellFonts {
  sans: string
  mono: string
}

function cellFonts(): CellFonts {
  const style = getComputedStyle(document.documentElement)
  return {
    sans: `12px ${style.getPropertyValue('--font-interface')}`,
    mono: `12px ${style.getPropertyValue('--font-code')}`,
  }
}

function textWidth(text: string, font: string) {
  measurer ??= document.createElement('canvas').getContext('2d')
  const sample = text.slice(0, MEASURED_CHARS)
  if (!measurer) return sample.length * 7
  if (lastMeasurerFont !== font) {
    measurer.font = font
    lastMeasurerFont = font
  }
  return measurer.measureText(sample).width
}

function isMonoCell(column: GridColumn, value: unknown): boolean {
  return (
    Boolean(column.mono) ||
    column.kind === 'number' ||
    column.kind === 'date' ||
    column.kind === 'timestamp' ||
    (value !== null && typeof value === 'object')
  )
}

function fitWidth(column: GridColumn, rows: Row[], fonts: CellFonts, notes?: readonly (string | null)[]) {
  const header = Math.ceil(textWidth(column.name, fonts.sans)) + HEADER_CHROME
  const longest = rows.slice(0, 100).reduce((max, row, index) => {
    const value = row[column.name]
    const mono = isMonoCell(column, value)
    const baseText = column.print ? numberText(value, column) : cellText(value, column)
    const note = notes?.[index]
    const text = note ? `${note}${NOTE_GAP_SPACES}${baseText}` : baseText
    return Math.max(max, textWidth(text, mono ? fonts.mono : fonts.sans))
  }, 0)
  return Math.max(header, Math.min(MAX_FIT_WIDTH, Math.ceil(longest) + CELL_PADDING))
}

function cellTitle(value: unknown, note: string | null) {
  if (note) return note
  if (value === null || value === undefined) return undefined
  const text = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value)
  return text.length > MAY_BE_CUT_OFF_PAST_CHARS ? text : undefined
}

const deleted = (row: Row) => row._deleted === true

const features = tableFeatures({ columnVisibilityFeature, columnSizingFeature, columnResizingFeature })

interface DataGridProps {
  columns: GridColumn[]
  rows: Row[]
  offset: number
  stale?: boolean
  sort: SortSpec[]
  onSortChange: (sort: SortSpec[]) => void
  filters?: ColumnFilter[]
  onFiltersChange?: (filters: ColumnFilter[]) => void
  hidden: string[]
  onHiddenChange: (hidden: string[]) => void
  onColumnLineage?: (column: string) => void
  emptyMessage?: ReactNode
  fill?: boolean
  cellNotes?: Readonly<Record<string, readonly (string | null)[]>>
  highlightedRowStore?: ReadableStore<number | null>
  onHoverRow?: (rowIndex: number | null) => void
}

function useScrollerWidth() {
  const store = useLocalStore(createScrollerWidthStore)
  const width = useStore(store)
  return [store.attach, width] as const
}

interface DataGridBodyProps {
  columns: GridColumn[]
  rows: Row[]
  offset: number
  stale: boolean
  emptyMessage: ReactNode
  cellNotes?: Readonly<Record<string, readonly (string | null)[]>>
  highlightedRowStore?: ReadableStore<number | null>
  onHoverRow?: (rowIndex: number | null) => void
}

function cellClassName(column: GridColumn, value: unknown): string {
  const temporal = column.kind === 'date' || column.kind === 'timestamp'
  const mono = column.mono || temporal
  return cn(
    'border-divider truncate border-b px-3 py-2',
    column.kind === 'number' && 'text-right font-mono tabular-nums',
    mono && 'font-mono tabular-nums',
    column.muted && 'text-muted-foreground',
    deltaToneClass(value, column),
  )
}

function DataGridBody({
  columns,
  rows,
  offset,
  stale,
  emptyMessage,
  cellNotes,
  highlightedRowStore,
  onHoverRow,
}: DataGridBodyProps) {
  const attachHighlight = highlightedRowStore
    ? (tbody: HTMLTableSectionElement | null) => {
        if (!tbody) return
        let current: number | null = null
        const apply = () => {
          const next = highlightedRowStore.getSnapshot()
          if (current === next) return
          if (current !== null) tbody.children[current]?.removeAttribute('data-highlighted')
          if (next !== null) tbody.children[next]?.setAttribute('data-highlighted', 'true')
          current = next
        }
        apply()
        const stop = highlightedRowStore.subscribe(apply)
        return () => {
          stop()
          if (current !== null) tbody.children[current]?.removeAttribute('data-highlighted')
        }
      }
    : undefined
  return (
    <TableBody
      ref={attachHighlight}
      className={cn('transition-opacity', stale && 'opacity-50')}
      onMouseLeave={onHoverRow ? () => onHoverRow(null) : undefined}
    >
      {rows.length === 0 ? (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={columns.length + 2} className="h-32">
            <Empty size="sm">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <RowsIcon />
                </EmptyMedia>
                <EmptyTitle>{emptyMessage}</EmptyTitle>
              </EmptyHeader>
            </Empty>
          </TableCell>
        </TableRow>
      ) : (
        rows.map((row, rowIndex) => (
          <TableRow
            key={rowIndex}
            onMouseEnter={onHoverRow ? () => onHoverRow(rowIndex) : undefined}
            className={cn(
              'border-0 data-[highlighted=true]:bg-subtle',
              deleted(row) && 'text-muted-foreground decoration-faint-foreground line-through',
            )}
          >
            <TableCell
              title={deleted(row) ? 'Deleted at the source' : undefined}
              className="border-divider text-faint-foreground border-r border-b px-3 py-2 text-right font-mono tabular-nums"
            >
              {offset + rowIndex + 1}
            </TableCell>
            {columns.map((column) => {
              const value = row[column.name]
              const note = cellNotes?.[column.name]?.[rowIndex] ?? null
              return (
                <TableCell
                  key={column.name}
                  title={cellTitle(value, note)}
                  className={cellClassName(column, value)}
                >
                  <CellValue value={value} column={column} note={note} />
                </TableCell>
              )
            })}
            <TableCell className="border-divider border-b p-0" />
          </TableRow>
        ))
      )}
    </TableBody>
  )
}

const ROW_NUMBER_COLUMN_ID = '\0_row'

function visibleGridColumns(columns: GridColumn[], hidden: string[]) {
  if (hidden.length === 0) return columns
  const hiddenSet = new Set(hidden)
  return columns.filter((column) => !hiddenSet.has(column.name))
}

export function DataGrid({
  columns,
  rows,
  offset,
  stale = false,
  sort,
  onSortChange,
  filters,
  onFiltersChange,
  hidden,
  onHiddenChange,
  onColumnLineage,
  emptyMessage = 'No rows',
  fill = true,
  cellNotes,
  highlightedRowStore,
  onHoverRow,
}: DataGridProps) {
  const visibleColumns = visibleGridColumns(columns, hidden)
  const signature = columnsSignature(columns)
  const resized = useSelector(columnWidthsStore, (state) => resizedWidthsFor(state, signature))
  const fitted = columnWidthsStore.fitFor(signature, rows.length > 0, () => {
    const fonts = cellFonts()
    return Object.fromEntries(
      columns.map((column) => [column.name, fitWidth(column, rows, fonts, cellNotes?.[column.name])]),
    )
  })

  const [tableRef, available] = useScrollerWidth()

  const rowNumberWidth = Math.max(48, String(offset + rows.length).length * 8 + 24)
  const sizes = columnSizes(
    { fitted, resized },
    { columns, hidden, available: fill ? available : 0, rowNumberWidth },
  )
  const columnDefs = [
    { id: ROW_NUMBER_COLUMN_ID, size: rowNumberWidth, enableResizing: false, enableHiding: false },
    ...columns.map((column): ColumnDef<typeof features, Row> => ({
      id: column.name,
      accessorFn: (row) => row[column.name],
      size: sizes[column.name],
      minSize: 64,
      maxSize: 2400,
    })),
  ]

  const table = useTable({
    features,
    columns: columnDefs,
    data: rows,
    columnResizeMode: 'onChange',
    state: {
      columnVisibility: Object.fromEntries(
        hidden.filter((name) => name !== ROW_NUMBER_COLUMN_ID).map((name) => [name, false]),
      ),
      columnSizing: resized,
    },
    onColumnVisibilityChange: () => {},
    onColumnSizingChange: (update) => {
      columnWidthsStore.reportSizing(
        signature,
        columns.map((column) => column.name),
        update,
      )
    },
  })

  const byName = new Map(columns.map((column) => [column.name, column]))
  const setSort = (name: string, desc: boolean | null) =>
    onSortChange(desc === null ? [] : [{ column: name, desc }])
  const setFilter = (name: string, filter: ColumnFilter | null) =>
    onFiltersChange?.([...(filters ?? []).filter((f) => f.column !== name), ...(filter ? [filter] : [])])

  return (
    <table
      ref={tableRef}
      data-slot="data-grid"
      className="text-foreground table-fixed border-separate border-spacing-0 text-xs"
      style={{ width: `max(100%, ${table.getTotalSize()}px)` }}
    >
      <colgroup>
        {table.getVisibleLeafColumns().map((column) => (
          <col key={column.id} style={{ width: column.getSize() }} />
        ))}
        <col />
      </colgroup>
      {/* Chromium: backdrop-filter on a sticky header breaks nested border-radius clipping (Card inside SidebarPane), leaving square corners behind the radius. */}
      <TableHeader className="bg-card in-data-[slot=card]:bg-card sticky top-0 z-(--z-sticky)">
        {table.getHeaderGroups().map((group) => (
          <TableRow key={group.id} className="hover:bg-transparent">
            {group.headers.map((header) => {
              const column = byName.get(header.column.id)
              return (
                <TableHead
                  key={header.id}
                  className={cn(
                    'group/head border-divider relative border-b ps-1 pe-0.5',
                    !column && 'border-r',
                  )}
                >
                  {column ? (
                    <div className="flex min-w-0 items-center">
                      <ColumnHeader
                        column={column}
                        sort={sort.find((s) => s.column === column.name)}
                        filter={filters?.find((f) => f.column === column.name)}
                        canFilter={Boolean(onFiltersChange)}
                        onSort={(desc) => setSort(column.name, desc)}
                        onFilter={(filter) => setFilter(column.name, filter)}
                        onHide={() => onHiddenChange([...hidden, column.name])}
                        onLineage={onColumnLineage ? () => onColumnLineage(column.name) : undefined}
                      />
                    </div>
                  ) : (
                    <span className="sr-only">Row</span>
                  )}
                  {header.column.getCanResize() && (
                    // oxlint-disable-next-line jsx-a11y/interactive-supports-focus, jsx-a11y/no-noninteractive-element-interactions -- resizing is pointer-only (drag, double-click resets); the separator is for screen readers
                    <div
                      role="separator"
                      aria-orientation="vertical"
                      aria-label={`Resize ${header.column.id}`}
                      onMouseDown={header.getResizeHandler()}
                      onTouchStart={header.getResizeHandler()}
                      onDoubleClick={() => header.column.resetSize()}
                      className="absolute inset-y-0 -end-1.5 z-10 flex w-3 cursor-col-resize justify-center select-none"
                    >
                      <span
                        className={cn(
                          'bg-divider my-3 w-px transition-colors group-hover/head:bg-faint-foreground',
                          header.column.getIsResizing() && 'bg-primary! my-0',
                        )}
                      />
                    </div>
                  )}
                </TableHead>
              )
            })}
            <TableHead className="border-divider border-b p-0" aria-hidden />
          </TableRow>
        ))}
      </TableHeader>
      <DataGridBody
        columns={visibleColumns}
        rows={rows}
        offset={offset}
        stale={stale}
        emptyMessage={emptyMessage}
        cellNotes={cellNotes}
        highlightedRowStore={highlightedRowStore}
        onHoverRow={onHoverRow}
      />
    </table>
  )
}

export function DataGridSkeleton({ rows = 12 }: { rows?: number }) {
  return (
    <div className="flex flex-col">
      <div className="border-divider flex h-9 items-center gap-6 border-b px-3">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-3.5 w-24" />
        ))}
      </div>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="border-divider flex h-[33px] items-center gap-6 border-b px-3">
          {Array.from({ length: 5 }, (_, j) => (
            <Skeleton key={j} className="h-3 w-24" style={{ opacity: 1 - i / rows }} />
          ))}
        </div>
      ))}
    </div>
  )
}

export function ColumnsMenu({
  columns,
  hidden,
  onHiddenChange,
}: {
  columns: GridColumn[]
  hidden: string[]
  onHiddenChange: (hidden: string[]) => void
}) {
  const hiddenCount = columns.filter((column) => hidden.includes(column.name)).length
  const visibleCount = columns.length - hiddenCount

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="plain" size="sm">
            <DataSettingsIcon data-icon="inline-start" />
            Columns
            {hiddenCount > 0 && (
              <span className="text-muted-foreground font-mono text-2xs tabular-nums">
                {visibleCount}/{columns.length}
              </span>
            )}
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="max-h-80 w-52">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Visible columns</DropdownMenuLabel>
          {columns.map((column) => (
            <DropdownMenuCheckboxItem
              key={column.name}
              checked={!hidden.includes(column.name)}
              closeOnSelect={false}
              onCheckedChange={(checked) =>
                onHiddenChange(
                  checked ? hidden.filter((name) => name !== column.name) : [...hidden, column.name],
                )
              }
            >
              <span className="truncate">{column.name}</span>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
        {hiddenCount > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onHiddenChange([])}>Show all</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function QueryError({ message }: { message: string }) {
  return (
    <div className="p-4">
      <Alert variant="destructive" role="alert">
        <WarningIcon />
        <AlertDescription className="whitespace-pre-wrap">{message}</AlertDescription>
      </Alert>
    </div>
  )
}
