import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Card, CardContent } from '~/components/ui/card'
import { toast } from '~/components/ui/toast'
import { filterOptionsQuery } from '~/features/dashboard/dashboard-data'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { canDrill, xColumn, type ChartPick } from '~/features/dashboard/drill/drill-actions'
import { grainLabel } from '~/features/dashboard/filters/grain'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import { KpiPoint } from '~/features/dashboard/widgets/kpi-point'
import { KpiValue } from '~/features/dashboard/widgets/kpi-widget'
import type { ChartOverlay } from '~/features/dashboard/widgets/chart-overlay'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import { paletteScope } from '~/features/dashboard/widgets/palettes'
import { WidgetBody, WidgetError } from '~/features/dashboard/widgets/widget'
import { createWidgetPickStore, shownWidgetPick } from '~/features/dashboard/widgets/widget-pick-store'
import { askWhy } from '~/features/explore/ask-why'
import { PointMenu } from '~/features/explore/point-menu'
import {
  pickedPoint,
  pointCopyText,
  pointOffer,
  pointShape,
  pointTitle,
  type OnlyValue,
  type PointContext,
} from '~/features/explore/point-actions'
import type { ExploreHoverState } from '~/features/explore/explore-hover-store'
import { ExploreResultGrid } from '~/features/explore/result-table'
import { bucketFigures, hasBucketFigures } from '~/features/explore/series-figures'
import { SeriesStats } from '~/features/explore/series-stats'
import type { ExploreUrlActions } from '~/features/explore/use-explore-url'
import { useAskAgent } from '~/features/shell/editor-column'
import { useMayAskAgent } from '~/lib/auth'
import { useProjectCurrency } from '~/lib/project'
import { useLocalStore, useSelector, useStore } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'
import type { DashboardDef, DashboardFilter, ExploreData, ExplorePoint, WidgetDef } from '~/lib/engine'
import { cn } from '~/lib/cn'

export function copyText(text: string) {
  void navigator.clipboard.writeText(text).then(
    () => toast({ title: 'Copied', type: 'success' }),
    () => toast({ title: "Couldn't copy to the clipboard", type: 'error' }),
  )
}

interface ExploreWidgetProps {
  dashboard: DashboardDef
  filters: DashboardFilter[]
  filterState?: FilterState
  widget: WidgetDef
  data: ExploreData
  actions: ExploreUrlActions
  loading: boolean
  openPoint: ExplorePoint | undefined
  showRawBehind: boolean
  hoverStore: ReadableStore<ExploreHoverState | null>
  onHoverRow?: (rowIndex: number | null) => void
  onCopyData: () => void
  onViewSql: () => void
}

function ExploreBucketStats({
  widget,
  data,
  openPoint,
  hoverStore,
  currency,
  onPick,
}: {
  widget: WidgetDef
  data: ExploreData
  openPoint: ExplorePoint | undefined
  hoverStore: ReadableStore<ExploreHoverState | null>
  currency: string | undefined
  onPick: ((pick: ChartPick) => void) | undefined
}) {
  const hoveredRowIndex = useSelector(hoverStore, (hover) => hover?.rowIndex ?? null)
  const today = useProjectToday()
  const { result, grain } = data.widget
  const stats = bucketFigures({
    widget,
    result,
    breakdown: data.breakdown,
    grain,
    today,
    openBucket: openPoint?.x,
    hoveredRowIndex,
    comparisonData: data.comparisonData,
    calculation: data.calculation,
    currency,
  })
  if (stats === null || grain === null) return null
  return (
    <SeriesStats
      bucketLabel={grainLabel(stats.bucket, grain)}
      cue={stats.cue}
      paceReadout={stats.paceReadout}
      figures={stats.figures}
      currency={currency}
      onPick={onPick}
    />
  )
}

function canPickExplorePoints(
  widget: WidgetDef,
  filters: DashboardFilter[],
  rowsBehind: boolean,
  mayAsk: boolean,
): boolean {
  return widget.type !== 'table' && canDrill(widget, filters, rowsBehind || mayAsk)
}

export function ExploreWidget({
  dashboard,
  filters,
  filterState,
  widget,
  data,
  actions,
  loading,
  openPoint,
  showRawBehind,
  hoverStore,
  onHoverRow,
  onCopyData,
  onViewSql,
}: ExploreWidgetProps) {
  const projectCurrency = useProjectCurrency()
  const currency = dashboard.currency ?? projectCurrency
  const pickStore = useLocalStore(createWidgetPickStore)
  const pickState = useStore(pickStore)
  const pick = shownWidgetPick(pickState)
  const mayAsk = useMayAskAgent()
  const { rowsBehind, comparisonRows } = data.narrowable
  const onPick = canPickExplorePoints(widget, filters, rowsBehind, mayAsk) ? pickStore.pick : undefined
  const showStats = hasBucketFigures(widget, data.widget.result, data.widget.grain)
  const overlay: ChartOverlay = {
    comparison: data.comparisonData,
    calculation: data.calculation,
    rawSeries: data.rawSeries,
    showRawBehind,
  }
  return (
    <>
      <div
        {...paletteScope(widget.palette)}
        data-slot="widget"
        data-widget={widget.type}
        className={cn('flex flex-col gap-4', widget.type === 'kpi' && 'max-w-md')}
      >
        {showStats && (
          <ExploreBucketStats
            widget={widget}
            data={data}
            openPoint={openPoint}
            hoverStore={hoverStore}
            currency={currency}
            onPick={onPick}
          />
        )}
        <ChartFrame kpi={widget.type === 'kpi'} legend={!showStats} loading={loading}>
          {data.widget.error && <WidgetError message={data.widget.error} />}
          {data.widget.result && (
            <DrawnWidget
              widget={widget}
              data={data}
              result={data.widget.result}
              currency={currency}
              filters={filters}
              overlay={overlay}
              hoverStore={hoverStore}
              onHoverRow={onHoverRow}
              onPick={onPick}
              comparisonPicked={comparisonRows !== null || mayAsk}
            />
          )}
        </ChartFrame>
      </div>
      {pick && (
        <PickedPoint
          open={pickState.kind === 'open'}
          pick={pick}
          dashboardId={dashboard.id}
          currency={currency}
          mayAsk={mayAsk}
          widget={widget}
          data={data}
          filters={filters}
          filterState={filterState}
          actions={actions}
          onCopyData={onCopyData}
          onViewSql={onViewSql}
          onClose={pickStore.clear}
          onClosed={pickStore.finishClose}
        />
      )}
    </>
  )
}

interface ChartFrameProps {
  kpi: boolean
  legend: boolean
  loading: boolean
  children: ReactNode
}

function ChartFrame({ kpi, legend, loading, children }: ChartFrameProps) {
  return (
    <Card
      className={cn(
        '[&_line[data-slot=chart-grid]]:[stroke-dasharray:3_5]',
        !legend && '[&_[data-slot=chart-legend]]:hidden',
      )}
    >
      <CardContent
        className={cn(
          'flex min-h-0 flex-col transition-opacity',
          !kpi && 'h-[clamp(18rem,54svh,40rem)]',
          loading && 'opacity-50',
        )}
      >
        {children}
      </CardContent>
    </Card>
  )
}

interface DrawnWidgetProps {
  widget: WidgetDef
  data: ExploreData
  result: Result
  currency: string | undefined
  filters: DashboardFilter[]
  overlay: ChartOverlay
  hoverStore: ReadableStore<ExploreHoverState | null>
  onHoverRow?: (rowIndex: number | null) => void
  onPick: ((pick: ChartPick) => void) | undefined
  comparisonPicked: boolean
}

function DrawnWidget({
  widget,
  data,
  result,
  currency,
  filters,
  overlay,
  hoverStore,
  onHoverRow,
  onPick,
  comparisonPicked,
}: DrawnWidgetProps) {
  const highlightedRowIndex = useSelector(hoverStore, (hover) =>
    hover?.source === 'table' ? hover.rowIndex : null,
  )
  if (widget.type === 'table' && (data.comparisonData !== null || data.calculation !== null)) {
    return (
      <ExploreResultGrid
        widget={widget}
        data={data}
        currency={currency}
        hoverStore={hoverStore}
        onHoverRow={onHoverRow}
      />
    )
  }
  if (widget.type !== 'kpi') {
    return (
      <WidgetBody
        widget={widget}
        data={data.widget}
        result={result}
        currency={currency}
        filters={filters}
        overlay={overlay}
        highlightedRowIndex={highlightedRowIndex ?? undefined}
        onHoverRow={onHoverRow}
        onPick={onPick}
        inEditor={false}
        viewAsTable={false}
        pivotDisplay="values"
      />
    )
  }
  if (comparisonPicked && onPick) {
    return (
      <KpiValue
        widget={widget}
        result={result}
        comparison={data.widget.comparison}
        currency={currency}
        numberIsPoint
        onPickNumber={onPick}
        onPickComparison={onPick}
      />
    )
  }
  return (
    <KpiPoint title={widget.title} onPick={onPick}>
      <KpiValue
        widget={widget}
        result={result}
        comparison={data.widget.comparison}
        currency={currency}
        numberIsPoint={onPick !== undefined}
      />
    </KpiPoint>
  )
}

interface PickedPointProps extends Omit<
  ExploreWidgetProps,
  'dashboard' | 'loading' | 'openPoint' | 'showRawBehind' | 'hoverStore' | 'onHoverRow'
> {
  open: boolean
  pick: ChartPick
  dashboardId: string
  currency: string | undefined
  mayAsk: boolean
  onClose: () => void
  onClosed: () => void
}

function PickedPoint({
  open,
  pick,
  dashboardId,
  currency,
  mayAsk,
  filters,
  filterState,
  widget,
  data,
  actions,
  onCopyData,
  onViewSql,
  onClose,
  onClosed,
}: PickedPointProps) {
  const queryClient = useQueryClient()
  const options = useQuery(filterOptionsQuery(dashboardId, filters, filterState, queryClient))
  const askAgent = useAskAgent()
  const { result, breakdown, grain, grainFilter } = data.widget
  const context: PointContext = {
    ...pointShape(widget, result, breakdown, {
      rowsBehind: data.narrowable.rowsBehind,
      comparisonRows: data.narrowable.comparisonRows !== null,
    }),
    narrowable: data.narrowable,
    otherGrouped: data.otherGrouped,
    resolvedX: xColumn(widget, result?.columns[0]?.name),
    breakdown: data.breakdown,
    filters,
    read: data.widget.filters,
    options: options.data,
    grain,
    grainFilter,
    calculation: data.calculation,
    comparisonData: data.comparisonData,
  }
  const title = pointTitle(pickedPoint(pick), widget, grain)
  const copied = pointCopyText(pick, widget, result, currency)
  const why = askWhy(pickedPoint(pick), {
    widget,
    result,
    breakdown: data.breakdown,
    grain,
    currency,
    comparison: data.comparison,
    calculation: data.calculation,
    comparisonData: data.comparisonData,
  })

  function keepOnly(only: OnlyValue) {
    if (only.kind === 'narrowing') actions.keepOnly(only.narrowing)
    else actions.applyFilter(only.filter.id, only.filter.multiple ? [only.value] : only.value)
  }

  return (
    <PointMenu
      open={open}
      pick={pick}
      title={title}
      offer={pointOffer(pick, context)}
      onRowsBehind={actions.openPoint}
      onDrill={actions.drillInto}
      onOnly={keepOnly}
      onAskWhy={mayAsk ? () => askAgent(why.question, { kind: 'point', point: why.point }) : undefined}
      onCopyValue={copied === null ? undefined : () => copyText(copied)}
      onCopyData={onCopyData}
      onViewSql={onViewSql}
      onClose={onClose}
      onClosed={onClosed}
    />
  )
}
