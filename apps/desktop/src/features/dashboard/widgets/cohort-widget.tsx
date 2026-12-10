import type { MouseEvent } from 'react'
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
import type { Result } from '~/features/dashboard/widgets/chart-series'
import {
  cohortCellTitle,
  cohortGrid,
  cohortHeat,
  type CohortGrid,
  type CohortPeriod,
  type CohortRow,
} from '~/features/dashboard/widgets/cohort'
import { heatStyle } from '~/features/dashboard/widgets/pivot-widget'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { cn } from '~/lib/cn'
import { WidgetEmpty } from '~/features/dashboard/widgets/widget-empty'

interface CohortWidgetProps {
  widget: WidgetDef
  result: Result
  currency?: string
  onPick?: (pick: ChartPick) => void
}

const SIZE_CELL = 'text-muted-foreground text-right font-mono tabular-nums'

export function CohortWidget({ widget, result, currency, onPick }: CohortWidgetProps) {
  const grid = cohortGrid(widget, result)
  if (grid.rows.length === 0) return <WidgetEmpty />
  const { size } = grid
  const format = (value: number) => formatValue(value, { ...grid.print, currency })
  const count = (value: number | null) => (value === null ? '' : formatValue(value, size?.print))

  function cellClick(row: CohortRow, period: CohortPeriod) {
    return (event: MouseEvent) =>
      onPick?.({
        x: { column: grid.x, value: row.value },
        series: { column: grid.series, value: period.value },
        anchor: { x: event.clientX, y: event.clientY },
      })
  }

  return (
    <div className="isolate h-full [&>[data-slot=table-container]]:h-full [&>[data-slot=table-container]]:overflow-auto">
      <Table>
        <TableHeader className="bg-card sticky top-0 z-20">
          <TableRow>
            <TableHead className="bg-card sticky top-0 left-0 z-20">Cohort</TableHead>
            {size && <TableHead className="text-right">{size.label}</TableHead>}
            {grid.periods.map((period, c) => (
              <TableHead key={c} className="text-right">
                {period.label}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {grid.rows.map((row, r) => (
            <TableRow key={r}>
              <TableHead className="bg-card sticky left-0 z-10 h-auto">{row.label}</TableHead>
              {size && <TableCell className={SIZE_CELL}>{count(row.size)}</TableCell>}
              {row.cells.map((cell, c) => {
                const period = grid.periods[c]
                return (
                  <TableCell
                    key={c}
                    title={cohortCellTitle(grid, row, c, currency)}
                    className={cn(
                      'text-right font-mono tabular-nums',
                      onPick &&
                        cell !== undefined &&
                        period !== undefined &&
                        'cursor-pointer hover:ring-1 hover:ring-inset hover:ring-ring',
                    )}
                    style={heatStyle(cohortHeat(cell, grid))}
                    onClick={
                      onPick && cell !== undefined && period !== undefined
                        ? cellClick(row, period)
                        : undefined
                    }
                  >
                    {cell === undefined ? '' : format(cell)}
                  </TableCell>
                )
              })}
            </TableRow>
          ))}
        </TableBody>
        {grid.average && <CohortAverage average={grid.average} size={size} format={format} count={count} />}
      </Table>
    </div>
  )
}

interface CohortAverageProps {
  average: NonNullable<CohortGrid['average']>
  size: CohortGrid['size']
  format: (value: number) => string
  count: (value: number | null) => string
}

function CohortAverage({ average, size, format, count }: CohortAverageProps) {
  return (
    <TableFooter className="bg-card sticky bottom-0 z-20">
      <TableRow>
        <TableHead className="bg-card sticky left-0 z-20 h-auto">Average</TableHead>
        {size && <TableCell className={SIZE_CELL}>{count(size.total)}</TableCell>}
        {average.map((value, c) => (
          <TableCell key={c} className="text-right font-mono tabular-nums">
            {value === undefined ? '' : format(value)}
          </TableCell>
        ))}
      </TableRow>
    </TableFooter>
  )
}
