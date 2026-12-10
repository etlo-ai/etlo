import type { CSSProperties, MouseEvent } from 'react'
import { ArrowDownIcon, ArrowUpIcon, ChevronsUpDownIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from '~/components/ui/table'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { heatLevel } from '~/features/dashboard/widgets/cells'
import {
  pivotDisplayGrid,
  pivotGrid,
  sortPivotRows,
  type PivotColumn,
  type PivotDisplayMode,
  type PivotGrid,
  type PivotRow,
  type PivotSort,
  type PivotSortTarget,
} from '~/features/dashboard/widgets/pivot'
import { createPivotWidgetStore } from '~/features/dashboard/widgets/pivot-widget-store'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { cn } from '~/lib/cn'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

interface PivotWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  displayMode?: PivotDisplayMode
  onPick?: (pick: ChartPick) => void
}

const HEAT_MIN = 6
const HEAT_MAX = 70

export function heatStyle(level: number | null): CSSProperties | undefined {
  if (level === null) return undefined
  const strength = HEAT_MIN + (HEAT_MAX - HEAT_MIN) * level
  return { background: `color-mix(in oklch, var(--chart-1) ${strength}%, transparent)` }
}

function isTargetActive(sort: PivotSort | null, target: PivotSortTarget): boolean {
  if (sort === null || sort.target.kind !== target.kind) return false
  if (sort.target.kind === 'total' || target.kind === 'total') return true
  return sort.target.column === target.column
}

function PivotSortHead({
  label,
  target,
  sort,
  onSort,
}: {
  label: string
  target: PivotSortTarget
  sort: PivotSort | null
  onSort: (target: PivotSortTarget) => void
}) {
  const active = isTargetActive(sort, target)
  const Arrow = sort?.direction === 'asc' ? ArrowUpIcon : ArrowDownIcon
  const direction = sort?.direction === 'asc' ? 'ascending' : 'descending'
  return (
    <TableHead className="text-right" aria-sort={active ? direction : undefined}>
      <Button
        type="button"
        variant="plain"
        size="inline"
        onClick={() => onSort(target)}
        className="group/sort flex-row-reverse"
      >
        {label}
        {active ? (
          <Arrow className="text-foreground size-3" />
        ) : (
          <ChevronsUpDownIcon className="text-faint-foreground size-3 opacity-0 transition-opacity group-hover/sort:opacity-100" />
        )}
      </Button>
    </TableHead>
  )
}

export function PivotWidget({ widget, result, currency, displayMode = 'values', onPick }: PivotWidgetProps) {
  const pivotStore = useLocalStore(createPivotWidgetStore)
  const { sort } = useStore(pivotStore)
  const baseGrid = pivotGrid(widget, result)
  if (baseGrid.rows.length === 0) return <WidgetEmpty />
  const grid = pivotDisplayGrid(baseGrid, displayMode)
  const rows = sortPivotRows(
    grid.rows,
    grid.columns,
    sort,
    displayMode === 'row-percent' ? baseGrid.rows : undefined,
  )
  const format = (value: unknown) => formatValue(value, { ...grid.print, currency })

  function cellClick(row: PivotRow, column: PivotColumn) {
    return (event: MouseEvent) =>
      onPick?.({
        x: { column: grid.x, value: row.value },
        series: { column: grid.series, value: column.value },
        anchor: { x: event.clientX, y: event.clientY },
      })
  }

  return (
    <div className="isolate h-full [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto">
      <Table>
        <TableHeader className="bg-card sticky top-0 z-10">
          <TableRow>
            <TableHead className="bg-card sticky top-0 left-0 z-20" />
            {grid.columns.map((column, c) => (
              <PivotSortHead
                key={c}
                label={column.label}
                target={{ kind: 'column', column: String(column.value) }}
                sort={sort}
                onSort={pivotStore.sortBy}
              />
            ))}
            {grid.totals && (
              <PivotSortHead
                label="Total"
                target={{ kind: 'total' }}
                sort={sort}
                onSort={pivotStore.sortBy}
              />
            )}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row, r) => (
            <TableRow key={r}>
              <TableHead className="bg-card sticky left-0 z-10 h-auto">{row.label}</TableHead>
              {row.cells.map((cell, c) => {
                const col = grid.columns[c]
                return (
                  <TableCell
                    key={c}
                    className={cn(
                      'text-right font-mono tabular-nums',
                      cell === null && 'text-muted-foreground',
                      onPick &&
                        cell !== undefined &&
                        col !== undefined &&
                        'cursor-pointer hover:ring-1 hover:ring-inset hover:ring-ring',
                    )}
                    style={widget.heat ? heatStyle(heatLevel(cell, grid.range)) : undefined}
                    onClick={
                      onPick && cell !== undefined && col !== undefined ? cellClick(row, col) : undefined
                    }
                  >
                    {cell === undefined ? '' : format(cell)}
                  </TableCell>
                )
              })}
              {grid.totals && (
                <TableCell
                  className={cn(
                    'text-right font-mono font-medium tabular-nums',
                    row.total === null && 'text-muted-foreground',
                  )}
                >
                  {row.total === null ? '' : format(row.total)}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
        {grid.totals && <PivotTotals totals={grid.totals} format={format} />}
      </Table>
    </div>
  )
}

interface PivotTotalsProps {
  totals: NonNullable<PivotGrid['totals']>
  format: (value: unknown) => string
}

function PivotTotals({ totals, format }: PivotTotalsProps) {
  return (
    <TableFooter className="bg-card sticky bottom-0 z-10">
      <TableRow>
        <TableHead className="bg-card sticky left-0 z-20 h-auto">Total</TableHead>
        {totals.columns.map((total, c) => (
          <TableCell key={c} className="text-right font-mono tabular-nums">
            {total === null ? '' : format(total)}
          </TableCell>
        ))}
        <TableCell className="text-right font-mono tabular-nums">
          {totals.grand === null ? '' : format(totals.grand)}
        </TableCell>
      </TableRow>
    </TableFooter>
  )
}
