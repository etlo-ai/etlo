import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import type { PrintStyle } from '~/features/dashboard/widgets/print-style'
import {
  parseSparklineValues,
  sparklineGeometry,
  sparklineStats,
} from '~/features/dashboard/widgets/table-sparkline'
import { formatValue } from '~/lib/format'

const WIDTH = 64
const HEIGHT = 20
const PAD = 2

interface TableSparklineProps {
  value: unknown
  print: PrintStyle
  currency: string | undefined
}

export function TableSparkline({ value, print, currency }: TableSparklineProps) {
  const values = parseSparklineValues(value)
  if (!values) return <span className="text-muted-foreground">—</span>
  const stats = sparklineStats(values)
  const geometry = sparklineGeometry(values, WIDTH, HEIGHT, PAD)
  if (!stats || !geometry) return <span className="text-muted-foreground">—</span>
  const fmt = (n: number) => formatValue(n, { ...print, currency })
  const summary =
    stats.count === 1
      ? fmt(stats.start)
      : `${fmt(stats.start)} → ${fmt(stats.end)} · ${fmt(stats.min)} / ${fmt(stats.max)}`

  return (
    <Tooltip type="label">
      <TooltipTrigger render={<span className="inline-flex items-center align-middle" />}>
        <svg
          data-slot="table-sparkline"
          width={WIDTH}
          height={HEIGHT}
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="block overflow-visible"
          aria-label={summary}
        >
          {geometry.path !== '' && (
            <path
              d={geometry.path}
              fill="none"
              stroke="var(--chart-1)"
              strokeWidth={1.5}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          )}
          <circle cx={geometry.end.x} cy={geometry.end.y} r={2} fill="var(--chart-1)" />
        </svg>
      </TooltipTrigger>
      <TooltipContent className="tabular-nums">{summary}</TooltipContent>
    </Tooltip>
  )
}
