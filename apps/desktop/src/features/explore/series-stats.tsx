import type { MouseEvent, ReactNode } from 'react'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import type { BucketFigures, SeriesFigure } from '~/features/explore/series-figures'
import { Item, ItemButton } from '~/components/ui/item'
import { formatValue } from '~/lib/format'

interface SeriesStatsProps {
  bucketLabel: string
  cue?: string | null
  paceReadout?: string | null
  figures: BucketFigures['figures']
  currency: string | undefined
  onPick: ((pick: ChartPick) => void) | undefined
}

export function SeriesStats({
  bucketLabel,
  cue = null,
  paceReadout = null,
  figures,
  currency,
  onPick,
}: SeriesStatsProps) {
  return (
    <div data-slot="series-stats" className="flex flex-col gap-3">
      <div className="flex min-h-5 flex-wrap items-baseline gap-x-3 gap-y-1">
        <p data-slot="series-stats-bucket" className="font-heading text-sm leading-none font-medium">
          {bucketLabel}
        </p>
        {cue && (
          <span data-slot="series-stats-cue" className="text-muted-foreground text-xs leading-none">
            {cue}
          </span>
        )}
        {paceReadout && (
          <span
            data-slot="series-stats-pace"
            className="text-muted-foreground ms-auto font-mono text-xs leading-none tabular-nums"
          >
            {paceReadout}
          </span>
        )}
      </div>
      <ul className="-mx-2 flex flex-wrap gap-x-4 gap-y-1">
        {figures.map((figure) => (
          <li key={figure.key}>
            <Stat figure={figure} currency={currency} onPick={onPick} />
          </li>
        ))}
      </ul>
    </div>
  )
}

interface StatProps {
  figure: SeriesFigure
  currency: string | undefined
  onPick: ((pick: ChartPick) => void) | undefined
}

const STAT = 'w-auto flex-nowrap items-stretch'

function StatAccent({ color }: { color: string }) {
  return <span aria-hidden className="w-0.5 shrink-0 rounded-full" style={{ background: color }} />
}

function StatBody({ figure, currency }: { figure: SeriesFigure; currency: string | undefined }) {
  const { comparison } = figure
  return (
    <span className="flex min-w-24 flex-col items-start gap-1">
      <span className="text-muted-foreground max-w-40 truncate text-xs leading-none">{figure.label}</span>
      <span className="flex min-h-[1.625rem] flex-wrap items-center gap-x-2 gap-y-1">
        <span data-slot="series-stats-value" className="text-sm leading-none font-medium tabular-nums">
          {formatValue(figure.value, { ...figure.print, currency })}
        </span>
        {comparison && (
          <span data-slot="series-stats-comparison" className="inline-flex items-center gap-1.5">
            {comparison.change && <ChangeBadge change={comparison.change} size="kpi" />}
            <span className="text-muted-foreground text-xs leading-none whitespace-nowrap tabular-nums">
              {comparison.label}
            </span>
          </span>
        )}
      </span>
    </span>
  )
}

function Stat({ figure, currency, onPick }: StatProps) {
  const { pick } = figure
  const body: ReactNode = (
    <>
      <StatAccent color={figure.color} />
      <StatBody figure={figure} currency={currency} />
    </>
  )
  if (!onPick || !pick) {
    return (
      <Item size="sm" className={STAT}>
        {body}
      </Item>
    )
  }
  return (
    <ItemButton
      size="sm"
      className={STAT}
      onClick={(event: MouseEvent) =>
        onPick({ series: pick, anchor: { x: event.clientX, y: event.clientY } })
      }
    >
      {body}
    </ItemButton>
  )
}
