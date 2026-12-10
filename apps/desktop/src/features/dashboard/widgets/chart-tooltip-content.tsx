import { ChartTooltipFrame } from '~/components/ui/chart'
import type { ChartTooltipModel, TooltipComparison } from '~/features/dashboard/widgets/chart-tooltip'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import { cn } from '~/lib/cn'

const VALUE_CHIP = 'rounded-sm px-1.5 py-0.5 font-mono text-2xs font-medium tabular-nums'

function TooltipComparisonSection({ comparison }: { comparison: TooltipComparison }) {
  return (
    <>
      <div className="flex w-full items-center gap-2">
        <span className="border-muted-foreground w-2 shrink-0 border-t-[1.5px] border-dashed" />
        <span className="text-muted-foreground mr-auto pr-4 wrap-anywhere">{comparison.label}</span>
        <span className={cn(VALUE_CHIP, 'bg-subtle text-muted-foreground')}>{comparison.valueText}</span>
      </div>
      {comparison.deltaText !== null && (
        <div className="border-divider mt-0.5 flex w-full items-center gap-2 border-t pt-1.5">
          <span className="text-muted-foreground mr-auto pr-3 text-2xs">Change</span>
          <span className="text-foreground font-mono text-2xs font-medium tabular-nums">
            {comparison.deltaText}
          </span>
          {comparison.deltaPercentText !== null && (
            <ChangeBadge
              size="kpi"
              change={{
                text: comparison.deltaPercentText,
                tone: comparison.deltaTone,
                direction: comparison.deltaDirection,
              }}
            />
          )}
        </div>
      )}
    </>
  )
}

export function TooltipBody({
  model,
  coordinate,
}: {
  model: ChartTooltipModel
  coordinate?: { x?: number; y?: number }
}) {
  return (
    <ChartTooltipFrame coordinate={coordinate}>
      {(model.header !== null || model.headerNote !== null) && (
        <div className="flex items-baseline justify-between gap-3">
          {model.header !== null && <span className="font-medium wrap-anywhere">{model.header}</span>}
          {model.headerNote !== null && (
            <span className="text-muted-foreground ml-auto font-mono text-2xs whitespace-nowrap tabular-nums">
              {model.headerNote}
            </span>
          )}
        </div>
      )}
      <div className="grid gap-1.5">
        {model.rows.map((row) => (
          <div key={row.key} className="flex w-full items-center gap-2">
            <span className="size-2 shrink-0 rounded-xs" style={{ background: row.color }} />
            <span className="text-muted-foreground mr-auto pr-4 wrap-anywhere">{row.label}</span>
            {row.shareText !== null && (
              <span className="text-muted-foreground font-mono text-2xs tabular-nums">{row.shareText}</span>
            )}
            <span className={cn(VALUE_CHIP, 'bg-muted text-foreground')}>{row.valueText}</span>
          </div>
        ))}
        {model.raw && (
          <div className="flex w-full items-center gap-2">
            <span className="bg-faint-foreground size-2 shrink-0 rounded-xs" />
            <span className="text-muted-foreground mr-auto pr-4 wrap-anywhere">{model.raw.label}</span>
            <span className="text-muted-foreground font-mono text-2xs tabular-nums">
              {model.raw.valueText}
            </span>
          </div>
        )}
        {model.comparison && <TooltipComparisonSection comparison={model.comparison} />}
      </div>
      {model.total !== null && (
        <div className="border-divider mt-0.5 flex w-full items-center gap-2 border-t pt-1.5">
          <span className="size-2 shrink-0" />
          <span className="text-foreground mr-auto pr-4 font-medium">{model.total.label}</span>
          <span className={cn(VALUE_CHIP, 'bg-muted text-foreground')}>{model.total.valueText}</span>
        </div>
      )}
    </ChartTooltipFrame>
  )
}

export interface TooltipFact {
  label: string
  valueText: string
}

interface TooltipFactsProps {
  header: string | null
  color: string
  rows: readonly TooltipFact[]
}

export function TooltipFacts({ header, color, rows }: TooltipFactsProps) {
  return (
    <>
      {header !== null && (
        <div className="flex items-center gap-1.5 font-medium wrap-anywhere">
          <span className="size-2 shrink-0 rounded-xs" style={{ background: color }} />
          <span>{header}</span>
        </div>
      )}
      <div className="grid gap-1">
        {rows.map((row) => (
          <div key={row.label} className="flex w-full items-center gap-2">
            <span className="text-muted-foreground mr-auto pr-3 whitespace-nowrap">{row.label}</span>
            <span className={cn(VALUE_CHIP, 'bg-muted text-foreground whitespace-nowrap')}>
              {row.valueText}
            </span>
          </div>
        ))}
      </div>
    </>
  )
}
