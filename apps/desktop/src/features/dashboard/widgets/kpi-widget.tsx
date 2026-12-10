import { FOCUS_RING } from '~/components/ui/focus'
import { toast } from '~/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { comparisonLabel } from '~/features/dashboard/filters/comparison-label'
import {
  kpiChange,
  kpiChangeLabel,
  kpiChangeTooltip,
  kpiCopyText,
  kpiDeltaText,
  kpiFit,
  kpiProgress,
  kpiReading,
  ROOMY_KPI_WIDTH_PX,
  type KpiProgress,
  type KpiTone,
} from '~/features/dashboard/widgets/kpi'
import { KpiComparisonPoint, KpiPoint } from '~/features/dashboard/widgets/kpi-point'
import { KpiSparkline } from '~/features/dashboard/widgets/kpi-sparkline'
import { labelStyle, printStyle } from '~/features/dashboard/widgets/print-style'
import { useElementWidth } from '~/hooks/use-element-width'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { cn } from '~/lib/cn'

interface KpiValueProps {
  widget: WidgetDef
  result: Result
  comparison: WidgetData['comparison']
  currency?: string
  inEditor?: boolean
  numberIsPoint?: boolean
  onPickNumber?: (pick: ChartPick) => void
  onPickComparison?: (pick: ChartPick) => void
}

const GOAL_TONE: Record<KpiTone, string> = {
  good: 'bg-success',
  bad: 'bg-destructive',
  flat: 'bg-[var(--chart-1)]',
}

function copyKpiValue(text: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast({ title: 'Copied', type: 'success' }),
    () => toast({ title: "Couldn't copy to the clipboard", type: 'error' }),
  )
}

function KpiNumberBlock({
  copyText,
  text,
  fontSizePx,
  unit,
  copyable,
}: {
  copyText: string
  text: string
  fontSizePx: number
  unit: string | undefined
  copyable: boolean
}) {
  const full = text === copyText ? undefined : copyText
  const number = <KpiNumber text={text} unit={unit} />
  if (!copyable) {
    return (
      <div
        data-slot="kpi-value"
        className="leading-[1.2] font-semibold tracking-[-0.01em] tabular-nums wrap-anywhere"
        style={{ fontSize: fontSizePx }}
      >
        {full === undefined ? (
          number
        ) : (
          <Tooltip>
            <TooltipTrigger render={<span />}>{number}</TooltipTrigger>
            <TooltipContent>{full}</TooltipContent>
          </Tooltip>
        )}
      </div>
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            data-slot="kpi-value"
            onClick={() => copyKpiValue(copyText)}
            className={cn(
              FOCUS_RING,
              'w-fit max-w-full cursor-pointer rounded-sm text-left leading-[1.2] font-semibold tracking-[-0.01em] tabular-nums wrap-anywhere',
            )}
            style={{ fontSize: fontSizePx }}
          >
            {number}
          </button>
        }
      />
      <TooltipContent>{full ?? 'Click to copy'}</TooltipContent>
    </Tooltip>
  )
}

export function KpiValue({
  widget,
  result,
  comparison,
  currency,
  inEditor = false,
  numberIsPoint = false,
  onPickNumber,
  onPickComparison,
}: KpiValueProps) {
  const { value, previous, trend, goal } = kpiReading(result, widget.goal)
  const style = printStyle(widget, 'value')
  const full = formatValue(value, { ...style, currency, compact: false })
  const short = formatValue(value, { ...style, currency, compact: true })
  const copyText = kpiCopyText(value, { ...style, currency })
  const label = (number: unknown) => formatValue(number, { ...labelStyle(style), currency })
  const [ref, width] = useElementWidth()
  const dense = width > 0 && width < ROOMY_KPI_WIDTH_PX
  const fit = kpiFit(full, short, width, style.compact)

  const fullLabel = widget.columns?.previous?.label ?? comparisonLabel(comparison)
  const shortLabel = widget.columns?.previous?.label ?? comparisonLabel(comparison, { short: true })
  const change =
    fullLabel === null
      ? null
      : kpiChange(value, previous, { format: style.format, lowerIsBetter: widget.lowerIsBetter })
  const earlier = typeof previous === 'number' ? label(previous) : null
  const delta = kpiDeltaText(value, previous, { ...style, currency })
  const wordings = [...new Set([earlier && `${fullLabel} · ${earlier}`, fullLabel, shortLabel])].filter(
    (wording): wording is string => Boolean(wording),
  )
  const comparisonText = change ? kpiChangeLabel(wordings, change.text, width) : null
  const progress = kpiProgress(value, goal, { lowerIsBetter: widget.lowerIsBetter })
  const copyable = !inEditor && !numberIsPoint && !onPickNumber && value !== null && value !== undefined

  return (
    <div ref={ref} className="flex min-h-0 min-w-0 flex-col gap-1">
      <KpiPoint title={widget.title} onPick={onPickNumber}>
        <KpiNumberBlock
          copyText={copyText}
          text={fit.text}
          fontSizePx={fit.fontSizePx}
          unit={style.unit}
          copyable={copyable}
        />
      </KpiPoint>
      {change && (
        <KpiComparisonPoint title={widget.title} onPick={onPickComparison}>
          <Tooltip>
            <TooltipTrigger
              render={
                <div className="text-muted-foreground flex max-w-full min-w-0 items-center gap-1.5 self-start text-xs whitespace-nowrap" />
              }
            >
              <ChangeBadge change={change} size="kpi" />
              {comparisonText && (
                <span data-slot="kpi-comparison" className="min-w-0 tabular-nums">
                  {comparisonText}
                </span>
              )}
            </TooltipTrigger>
            <TooltipContent>{kpiChangeTooltip(change, delta, fullLabel, earlier)}</TooltipContent>
          </Tooltip>
        </KpiComparisonPoint>
      )}
      {progress && <KpiGoal progress={progress} goal={label(goal)} dense={dense} />}
      {trend && (
        <KpiSparkline
          widget={widget}
          trend={trend}
          widthPx={width}
          formatValueText={(pointValue) => formatValue(pointValue, { ...style, currency, compact: false })}
          inEditor={inEditor}
        />
      )}
    </div>
  )
}

function KpiNumber({ text, unit }: { text: string; unit: string | undefined }) {
  const suffix = unit ? ` ${unit}` : ''
  if (!suffix || !text.endsWith(suffix)) return text
  return (
    <>
      {text.slice(0, -suffix.length)}
      <span className="text-muted-foreground ml-[0.25em] text-[0.55em] font-medium tracking-normal">
        {unit}
      </span>
    </>
  )
}

const GOAL_SHARE = 'text-muted-foreground shrink-0 text-xs tabular-nums'

function KpiGoal({ progress, goal, dense }: { progress: KpiProgress; goal: string; dense: boolean }) {
  const share = formatValue(progress.share, { format: 'percent', decimals: 0 })
  const shareMark = <span className="text-foreground font-mono text-2xs font-medium">{share}</span>
  return (
    <div data-slot="kpi-goal" className="mt-1 flex items-center gap-2">
      <div className="bg-muted h-1.5 min-w-8 flex-1 overflow-hidden rounded-full">
        <div
          className={cn('h-full rounded-full', GOAL_TONE[progress.tone])}
          style={{ width: `${progress.bar * 100}%` }}
        />
      </div>
      {dense ? (
        <Tooltip>
          <TooltipTrigger render={<span className={GOAL_SHARE} />}>{shareMark}</TooltipTrigger>
          <TooltipContent>{`${share} of the ${goal} goal`}</TooltipContent>
        </Tooltip>
      ) : (
        <span className={GOAL_SHARE}>
          {shareMark}
          {` of ${goal}`}
        </span>
      )}
    </div>
  )
}
