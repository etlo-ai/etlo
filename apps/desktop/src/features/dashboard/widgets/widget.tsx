import { memo, useRef, type ReactNode } from 'react'
import { HourglassIcon, XIcon } from 'lucide-react'
import { ExpandIcon, WarningIcon } from '~/components/icons'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '~/components/ui/card'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { toast } from '~/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { ignoredFiltersBadge, type IgnoredFiltersBadge } from '~/features/dashboard/blocks'
import { withSeriesInEffect, type Result } from '~/features/dashboard/widgets/chart-series'
import type { ChartOverlay } from '~/features/dashboard/widgets/chart-overlay'
import { CohortWidget } from '~/features/dashboard/widgets/cohort-widget'
import { csvFilename, downloadCsv, widgetCsv } from '~/features/dashboard/widgets/csv'
import { BlockHandle, type DragHandle } from '~/features/dashboard/dashboard-document'
import {
  canDrill,
  effectivePickWidget,
  resolveWidgetPick,
  xColumn,
  type ChartPick,
  type DrillTarget,
} from '~/features/dashboard/drill/drill-actions'
import { WidgetMenu } from '~/features/dashboard/drill/drill-menu'
import { DrillPopover } from '~/features/dashboard/drill/drill-popover'
import {
  activeExportFilters,
  canCopyImage,
  copyWidgetImage,
  exportImageToast,
  formatExportAsOf,
} from '~/features/dashboard/widgets/export-png'
import { FunnelWidget } from '~/features/dashboard/widgets/funnel-widget'
import type { GrainDrill } from '~/features/dashboard/filters/grain-drill'
import { KpiPoint } from '~/features/dashboard/widgets/kpi-point'
import { KpiValue } from '~/features/dashboard/widgets/kpi-widget'
import { MetricInfoPopover } from '~/features/dashboard/widgets/metric-info-popover'
import { paletteScope } from '~/features/dashboard/widgets/palettes'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import type { PivotDisplayMode } from '~/features/dashboard/widgets/pivot'
import { PivotWidget } from '~/features/dashboard/widgets/pivot-widget'
import { ScatterWidget } from '~/features/dashboard/widgets/scatter-widget'
import { canSearchTable } from '~/features/dashboard/widgets/table'
import {
  createTableWidgetStore,
  resolveTableState,
  type TableWidgetStore,
} from '~/features/dashboard/widgets/table-widget-store'
import { TableWidget } from '~/features/dashboard/widgets/table-widget'
import { WaterfallWidget } from '~/features/dashboard/widgets/waterfall-widget'
import { ChartWidget, PieWidget } from '~/features/dashboard/widgets/widget-charts'
import { createWidgetPickStore, shownWidgetPick } from '~/features/dashboard/widgets/widget-pick-store'
import {
  activeModePill,
  canViewAsTable,
  createWidgetViewStore,
  resolveWidgetView,
  type ActiveModePill,
} from '~/features/dashboard/widgets/widget-view-store'
import { pointCopyText, pointShape, pointsWithRows } from '~/features/explore/point-actions'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'
import type {
  DashboardFilter,
  ExplorePoint,
  FilterCapabilities,
  FilterOptions,
  FilterValues,
  SelectItemValue,
  WidgetData,
  WidgetDef,
} from '~/lib/engine'
import { cn } from '~/lib/cn'

interface WidgetProps {
  widget: WidgetDef
  data: WidgetData | undefined
  currency?: string
  syncedColors?: ReadonlyMap<string, string>
  pinnedColors?: ReadonlyMap<string, string>
  handle?: DragHandle
  loading?: boolean
  dashboardId: string
  filters: DashboardFilter[]
  filterCapabilities?: FilterCapabilities
  filterStateStore: ReadableStore<FilterValues>
  filterOptions?: FilterOptions
  onFilter: (filter: DashboardFilter, value: SelectItemValue) => void
  onDrill: (values: GrainDrill['values']) => void
  onNavigate: (target: DrillTarget) => void
  onExplore: (widgetId: string, point?: ExplorePoint) => void
  inEditor?: boolean
}

export function WidgetError({ message }: { message: string }) {
  const missing = /does not exist/i.test(message) && !/metric/i.test(message)
  if (missing) {
    return (
      <Empty size="sm" className="h-full">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <HourglassIcon />
          </EmptyMedia>
          <EmptyTitle>Waiting for the first sync</EmptyTitle>
        </EmptyHeader>
      </Empty>
    )
  }
  return (
    <Alert variant="destructive">
      <WarningIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

function IgnoredFiltersMark({ badge }: { badge: IgnoredFiltersBadge }) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Badge variant="outline" />}>{badge.label}</TooltipTrigger>
      <TooltipContent>{badge.tooltip}</TooltipContent>
    </Tooltip>
  )
}

const WIDGET_ACTIONS_REVEALED = cn(
  'group-hover/card:pointer-events-auto group-hover/card:w-auto group-hover/card:overflow-visible group-hover/card:pl-1.5 group-hover/card:opacity-100',
  'has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:w-auto has-[:focus-visible]:overflow-visible has-[:focus-visible]:pl-1.5 has-[:focus-visible]:opacity-100',
  'group-has-[[aria-expanded=true]]/card-header:pointer-events-auto group-has-[[aria-expanded=true]]/card-header:w-auto group-has-[[aria-expanded=true]]/card-header:overflow-visible group-has-[[aria-expanded=true]]/card-header:pl-1.5 group-has-[[aria-expanded=true]]/card-header:opacity-100',
)

function WidgetDescription({ text }: { text: string }) {
  return (
    <CardDescription className="col-span-full min-w-0 truncate">
      <Tooltip>
        <TooltipTrigger render={<span className="block truncate" />}>{text}</TooltipTrigger>
        <TooltipContent className="max-w-xs">{text}</TooltipContent>
      </Tooltip>
    </CardDescription>
  )
}

function ModePill({ pill, onDismiss }: { pill: ActiveModePill; onDismiss: () => void }) {
  return (
    <Button
      type="button"
      variant="secondary"
      size="xs"
      data-widget-mode-pill=""
      onClick={onDismiss}
      aria-label={`Reset ${pill.label} view`}
      tooltip={`Reset ${pill.label} view`}
    >
      {pill.label}
      <XIcon data-icon="inline-end" />
    </Button>
  )
}

export const Widget = memo(function Widget({
  widget: rawWidget,
  data,
  currency,
  syncedColors,
  pinnedColors,
  handle,
  loading = false,
  dashboardId,
  filters,
  filterCapabilities,
  filterStateStore,
  filterOptions,
  onFilter,
  onDrill,
  onNavigate,
  onExplore,
  inEditor = false,
}: WidgetProps) {
  const widget = resolvedWidget(rawWidget, data)
  const cardRef = useRef<HTMLDivElement>(null)
  const dependencies = data?.dependencies ?? []
  const pickStore = useLocalStore(createWidgetPickStore)
  const pickState = useStore(pickStore)
  const pick = shownWidgetPick(pickState)
  const viewStore = useLocalStore(createWidgetViewStore)
  const rawView = useStore(viewStore)
  const view = resolveWidgetView(rawView, widget.type, inEditor)
  const pill = activeModePill(widget.type, rawView, inEditor)
  const tableStore = useLocalStore(() => createTableWidgetStore(widget.sort ?? null))
  const pickWidget = effectivePickWidget(widget, view.viewAsTable)
  const resolvedX = xColumn(widget, data?.result?.columns[0]?.name)

  function handlePick(next: ChartPick) {
    const direct = pickStore.consumeDirect(next)
    const outcome = resolveWidgetPick(
      next,
      direct,
      pickWidget,
      resolvedX,
      filters,
      filterOptions,
      filterCapabilities,
    )
    switch (outcome.kind) {
      case 'filter':
        pickStore.clear()
        onFilter(outcome.filter, outcome.value)
        return
      case 'popover':
        pickStore.pick(outcome.pick)
        return
      case 'ignore':
        pickStore.clear()
        return
    }
  }

  function handleCopyImage() {
    const element = cardRef.current
    if (!element) return
    void copyWidgetImage(element, widget.id, {
      filters: activeExportFilters(
        widget,
        data?.filters,
        filters,
        filterStateStore.getSnapshot(),
        filterOptions,
      ),
      asOf: formatExportAsOf(data?.computedAt),
    }).then(
      (outcome) => toast(exportImageToast(outcome)),
      () => toast(exportImageToast('failed')),
    )
  }

  function handleDownloadCsv() {
    if (!data?.result) return
    const showingTable = widget.type === 'table' || view.viewAsTable
    const sorts = showingTable
      ? resolveTableState(tableStore.getSnapshot(), widget.sort ?? null).sorts
      : undefined
    downloadCsv(csvFilename(widget.id), widgetCsv(widget, data.result, { sorts }))
  }

  const rowsBehind = data?.rowsBehind === true
  const onPick = !inEditor && canDrill(widget, filters, rowsBehind) ? handlePick : undefined
  const kpi = widget.type === 'kpi'
  const showingTable = widget.type === 'table' || view.viewAsTable
  const canSearchRows = showingTable && canSearchTable(data?.result?.rows.length ?? 0)
  const body: ReactNode =
    data?.result && !kpi ? (
      <WidgetBody
        widget={widget}
        data={data}
        result={data.result}
        currency={currency}
        syncedColors={syncedColors}
        pinnedColors={pinnedColors}
        filters={filters}
        filterCapabilities={filterCapabilities}
        onPick={onPick}
        inEditor={inEditor}
        viewAsTable={view.viewAsTable}
        pivotDisplay={view.pivotDisplay}
        tableStore={inEditor ? undefined : tableStore}
      />
    ) : null

  const ignoredBadge = ignoredFiltersBadge(widget, filters)

  return (
    <Card
      ref={cardRef}
      {...paletteScope(widget.palette)}
      data-slot="widget"
      data-widget={widget.type}
      className="h-full overflow-visible shadow-none"
    >
      <CardHeader
        className={cn(
          'relative gap-x-0 has-data-[slot=card-action]:grid-cols-[minmax(0,1fr)_auto]',
          kpi && 'flex-1 grid-rows-[auto_minmax(0,1fr)]',
          kpi && !data?.error && 'min-h-0',
          inEditor && 'select-none',
        )}
      >
        <CardTitle
          data-slot="widget-title"
          className={cn('flex min-h-5 min-w-0 items-center gap-1.5', kpi && 'text-muted-foreground')}
        >
          <span className="min-w-0 truncate">{widget.title}</span>
          {!inEditor && data?.metricInfo && <MetricInfoPopover info={data.metricInfo} />}
          {ignoredBadge && <IgnoredFiltersMark badge={ignoredBadge} />}
        </CardTitle>
        {kpi && data?.result && (
          <div
            className={cn(
              'col-span-full flex min-h-0 min-w-0 flex-col justify-end self-stretch transition-opacity',
              loading && 'opacity-50',
            )}
          >
            <KpiPoint title={widget.title} onPick={onPick}>
              <KpiValue
                widget={widget}
                result={data.result}
                comparison={data.comparison}
                currency={currency}
                inEditor={inEditor}
                numberIsPoint={onPick !== undefined}
              />
            </KpiPoint>
          </div>
        )}
        {!kpi && widget.description && <WidgetDescription text={widget.description} />}
        <CardAction
          className={cn('row-span-1 flex items-center', pill && 'pl-1.5', inEditor && 'invisible')}
          inert={inEditor}
        >
          {pill && (
            <ModePill
              pill={pill}
              onDismiss={pill.kind === 'table' ? viewStore.exitViewAsTable : viewStore.resetPivotDisplay}
            />
          )}
          <div
            className={cn(
              'pointer-events-none flex w-0 items-center gap-1.5 overflow-hidden opacity-0 transition-opacity',
              !inEditor && WIDGET_ACTIONS_REVEALED,
            )}
          >
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Explore ${widget.title}`}
              tooltip="Explore"
              onClick={() => onExplore(widget.id)}
            >
              <ExpandIcon />
            </Button>
            <WidgetMenu
              dashboardId={dashboardId}
              widget={widget}
              filters={filters}
              filterStateStore={filterStateStore}
              dependencies={dependencies}
              result={data?.result}
              computedAt={data?.computedAt}
              viewAsTable={view.viewAsTable}
              onToggleViewAsTable={canViewAsTable(widget.type) ? viewStore.toggleViewAsTable : undefined}
              pivotDisplay={widget.type === 'pivot' ? view.pivotDisplay : undefined}
              onPivotDisplayChange={widget.type === 'pivot' ? viewStore.setPivotDisplay : undefined}
              canSearchRows={canSearchRows}
              onToggleSearchRows={canSearchRows ? tableStore.toggleSearch : undefined}
              onCopyImage={canCopyImage(widget.type, view.viewAsTable) ? handleCopyImage : undefined}
              onDownloadCsv={handleDownloadCsv}
              onNavigate={onNavigate}
              onExplore={() => onExplore(widget.id)}
            />
          </div>
        </CardAction>
        {handle && <BlockHandle handle={handle} className="rounded-t-lg" />}
      </CardHeader>
      {pick && !inEditor && (
        <DrillPopover
          open={pickState.kind === 'open'}
          pick={pick}
          widget={pickWidget}
          resolvedX={resolvedX}
          dashboardId={dashboardId}
          filters={filters}
          filterState={filterStateStore?.getSnapshot()}
          filterCapabilities={filterCapabilities}
          rowsBehind={pointsWithRows(
            pick,
            pointShape(pickWidget, data?.result, data?.breakdown ?? null, {
              rowsBehind,
              comparisonRows: false,
            }),
          )}
          copyValue={pointCopyText(pick, pickWidget, data?.result, currency)}
          grain={data?.grain ?? null}
          grainFilter={data?.grainFilter ?? null}
          onFilter={onFilter}
          onDrill={onDrill}
          onRowsBehind={(point) => onExplore(widget.id, point)}
          onClose={pickStore.clear}
          onClosed={pickStore.finishClose}
        />
      )}
      {data?.error && (
        <CardContent className="min-h-0 overflow-auto">
          <WidgetError message={data.error} />
        </CardContent>
      )}
      {body && (
        <CardContent
          className={cn('min-h-0 flex-1 transition-opacity', loading && 'opacity-50')}
          onClickCapture={
            onPick ? (event) => pickStore.noteClickModifier(event.metaKey || event.ctrlKey) : undefined
          }
        >
          {body}
        </CardContent>
      )}
    </Card>
  )
})

export interface WidgetBodyProps {
  widget: WidgetDef
  data: WidgetData
  result: Result
  currency?: string
  syncedColors?: ReadonlyMap<string, string>
  pinnedColors?: ReadonlyMap<string, string>
  filters?: DashboardFilter[]
  filterCapabilities?: FilterCapabilities
  overlay?: ChartOverlay
  highlightedRowIndex?: number
  onHoverRow?: (rowIndex: number | null) => void
  onPick?: (pick: ChartPick) => void
  inEditor?: boolean
  viewAsTable?: boolean
  pivotDisplay?: PivotDisplayMode
  tableStore?: TableWidgetStore
}

export function WidgetBody({
  widget,
  data,
  result,
  currency,
  syncedColors,
  pinnedColors,
  filters = [],
  filterCapabilities,
  overlay,
  highlightedRowIndex,
  onHoverRow,
  onPick,
  inEditor = false,
  viewAsTable = false,
  pivotDisplay = 'values',
  tableStore,
}: WidgetBodyProps) {
  if (viewAsTable) {
    return (
      <TableWidget
        widget={widget}
        result={result}
        currency={currency}
        filters={filters}
        filterCapabilities={filterCapabilities}
        onPick={onPick}
        inEditor={inEditor}
        tableStore={tableStore}
      />
    )
  }
  switch (widget.type) {
    case 'table':
      return (
        <TableWidget
          widget={widget}
          result={result}
          currency={currency}
          filters={filters}
          filterCapabilities={filterCapabilities}
          onPick={onPick}
          inEditor={inEditor}
          tableStore={tableStore}
        />
      )
    case 'pivot':
      return (
        <PivotWidget
          widget={widget}
          result={result}
          currency={currency}
          displayMode={pivotDisplay}
          onPick={onPick}
        />
      )
    case 'cohort':
      return <CohortWidget widget={widget} result={result} currency={currency} onPick={onPick} />
    case 'funnel':
      return (
        <FunnelWidget
          widget={widget}
          result={result}
          currency={currency}
          pinnedColors={pinnedColors}
          onPick={onPick}
        />
      )
    case 'waterfall':
      return <WaterfallWidget widget={widget} result={result} currency={currency} onPick={onPick} />
    case 'pie':
      return (
        <PieWidget
          widget={widget}
          result={result}
          currency={currency}
          syncedColors={syncedColors}
          onPick={onPick}
          inEditor={inEditor}
        />
      )
    case 'scatter':
      return (
        <ScatterWidget
          widget={withSeriesInEffect(widget, data.breakdown)}
          result={result}
          currency={currency}
          syncedColors={syncedColors}
          onPick={onPick}
          inEditor={inEditor}
        />
      )
    case 'kpi':
      return null
    case 'bar':
    case 'line':
    case 'area':
      return (
        <ChartWidget
          widget={widget}
          result={result}
          grain={data.grain}
          breakdown={data.breakdown}
          currency={currency}
          syncedColors={syncedColors}
          overlay={overlay}
          highlightedRowIndex={highlightedRowIndex}
          onHoverRow={onHoverRow}
          onPick={onPick}
          inEditor={inEditor}
        />
      )
  }
}
