import { comparisonLabel, type Timezone } from '@etlo/calendar'
import { useQuery } from '@tanstack/react-query'
import { useProjectCurrency } from '~/lib/project'

import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { DashboardIcon, WarningIcon } from '~/components/icons'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { Skeleton } from '~/components/ui/skeleton'
import { isWidget } from '~/features/dashboard/blocks'
import { dashboardQuery, readFilterState } from '~/features/dashboard/dashboard-data'
import { DashboardView } from '~/features/dashboard/dashboard-view'
import { SKELETON_DELAY_MS } from '~/features/dashboard/use-dashboard-switch'
import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import { createSqlDialogStore } from '~/features/dashboard/drill/drill-menu-store'
import { projectToday, ProjectTimezoneProvider } from '~/features/dashboard/filters/project-today'
import { exploreDataText } from '~/features/dashboard/widgets/copy-data'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import { retype } from '~/features/dashboard-editor/settings/chart-style'
import { sentFromExplore } from '~/features/explore/explore-chat'
import {
  ExploreBackBar,
  ExploreBar,
  ExploreHeader,
  StaleLinkNotice,
  TimeBar,
  type CutControls,
} from '~/features/explore/explore-chrome'
import { createExploreDisplayStore } from '~/features/explore/explore-display-store'
import { createExploreHoverStore } from '~/features/explore/explore-hover-store'
import { ExplorePanel, type MissingLine } from '~/features/explore/explore-panel'
import {
  initialMetricExploreCut,
  ownBreakdown,
  urlWithExplore,
  urlWithMetricExplore,
  widgetFilterRefs,
  type ExploreState,
} from '~/features/explore/explore-state'
import { copyText, ExploreWidget } from '~/features/explore/explore-widget'
import { missingControls } from '~/features/explore/missing-controls'
import { pointTitle } from '~/features/explore/point-actions'
import { ResultTable } from '~/features/explore/result-table'
import { RowsBehind, type RowsBehindTarget } from '~/features/explore/rows-behind'
import { useAskToAdd, type AskToAddControl } from '~/features/explore/use-ask-to-add'
import { useShownToChat } from '~/features/explore/use-explore-chat'
import { useExploreResult } from '~/features/explore/use-explore-result'
import { useExploreUrl, type ExploreUrlActions } from '~/features/explore/use-explore-url'
import { useRoomToEdit } from '~/features/shell/editor-column'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { useKeymap } from '~/lib/keymap'
import { createStore } from '~/lib/store'
import {
  client,
  type DashboardDef,
  type DashboardFilter,
  type ExploreCut,
  type ExploreData,
  type ExplorePoint,
  type WidgetDef,
  type WidgetType,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'

const GUTTER = 'px-6'

const LAYOUT = cn(
  'grid flex-1 grid-cols-1 content-start',
  "[grid-template-areas:'header'_'panel'_'body']",
  '@4xl:grid-cols-[minmax(0,1fr)_20rem] @4xl:grid-rows-[auto_1fr]',
  "@4xl:[grid-template-areas:'header_panel'_'body_panel']",
)

const SLOW_RELOAD_DELAY_MS = 300
const NO_FILTERS: DashboardFilter[] = []

function DeferredExploreSkeleton({ variant }: { variant: 'page' | 'body' }) {
  const show = useDelayedFlag(true, SKELETON_DELAY_MS)
  if (!show) return null
  if (variant === 'page') {
    return (
      <div className={cn(GUTTER, 'flex min-h-full flex-col gap-6 py-6')}>
        <Skeleton className="h-8 w-72 rounded-md" />
        <Skeleton className="h-[54svh]" />
      </div>
    )
  }
  return (
    <div className={cn(GUTTER, 'pt-6 [grid-area:body]')}>
      <Skeleton className="h-[54svh]" />
    </div>
  )
}

interface ExploreViewProps {
  dashboardId: string
  widgetId: string
  openingPoint: ExplorePoint | undefined
  backTo: string
  onBack: () => void
  onNavigate: (target: DrillTarget | { kind: 'dashboard'; id: string }) => void
}

interface ExploreLoadFailedProps {
  title: string
  error: Error
  backTo: string
  onBack: () => void
  onRetry: () => void
}

function ExploreLoadFailed({ title, error, backTo, onBack, onRetry }: ExploreLoadFailedProps) {
  return (
    <div data-slot="explore-view" className="flex h-full min-h-0 flex-col">
      <ExploreBackBar backTo={backTo} onBack={onBack} />
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <DashboardIcon />
          </EmptyMedia>
          <EmptyTitle>{title}</EmptyTitle>
          <EmptyDescription>{error.message}</EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button variant="outline" onClick={onRetry}>
            Try again
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  )
}

export function ExploreView({ dashboardId, widgetId, ...rest }: ExploreViewProps) {
  const definition = useQuery(dashboardQuery(dashboardId, readFilterState(dashboardId)))
  if (definition.error && !definition.data) {
    return (
      <ExploreLoadFailed
        title="Couldn't load dashboard"
        error={definition.error}
        backTo={rest.backTo}
        onBack={rest.onBack}
        onRetry={() => void definition.refetch()}
      />
    )
  }
  if (!definition.data) return <DeferredExploreSkeleton variant="page" />
  const { dashboard, timezone } = definition.data
  const widget = dashboard.blocks.filter(isWidget).find((block) => block.id === widgetId)
  if (!widget) return <DashboardView id={dashboardId} title={dashboard.title} onNavigate={rest.onNavigate} />
  return (
    <ExplorePage
      target={{ kind: 'dashboard', dashboardId }}
      dashboard={dashboard}
      widget={widget}
      timezone={timezone}
      {...rest}
    />
  )
}

interface MetricExploreViewProps extends Omit<ExploreViewProps, 'dashboardId' | 'widgetId'> {
  metricId: string
}

function MetricExploreViewLoaded({ metricId, ...rest }: MetricExploreViewProps) {
  const initialCutStore = useLocalStore(() =>
    createStore(initialMetricExploreCut(metricId, window.location.search), () => ({})),
  )
  const initialCut = useStore(initialCutStore)
  const initial = useQuery({
    queryKey: queryKeys.metrics.explore(metricId, initialCut),
    queryFn: () => client.metrics.explore(metricId, initialCut),
  })
  if (initial.error && !initial.data) {
    return (
      <ExploreLoadFailed
        title="Couldn't load metric"
        error={initial.error}
        backTo={rest.backTo}
        onBack={rest.onBack}
        onRetry={() => void initial.refetch()}
      />
    )
  }
  if (!initial.data) return <DeferredExploreSkeleton variant="page" />
  return (
    <ExplorePage
      target={{ kind: 'metric', metricId }}
      dashboard={initial.data.dashboard}
      widget={initial.data.widgetDef}
      timezone={initial.data.timezone}
      {...rest}
    />
  )
}

export function MetricExploreView(props: MetricExploreViewProps) {
  return <MetricExploreViewLoaded key={props.metricId} {...props} />
}

function drawnAs(widget: WidgetDef, type: WidgetType | undefined): WidgetDef {
  return type === undefined || type === widget.type ? widget : { ...widget, ...retype(widget, type) }
}

interface ExplorePageProps extends Omit<ExploreViewProps, 'dashboardId' | 'widgetId'> {
  target: RowsBehindTarget
  dashboard: DashboardDef
  widget: WidgetDef
  timezone: Timezone
}

function comparisonSqlLabel(comparison: ExploreData['comparison']): string {
  return comparison === null ? 'Comparison SQL' : `Comparison SQL · ${comparisonLabel(comparison)}`
}

import { deferredComponent } from '~/lib/deferred-component'

const SqlDialog = deferredComponent(() =>
  import('~/features/dashboard/drill/sql-dialog').then((m) => m.SqlDialog),
)

function ExploreSqlDialog({
  store,
  title,
  data,
  onNavigate,
}: {
  store: ReturnType<typeof createSqlDialogStore>
  title: string
  data: ExploreData | undefined
  onNavigate: (target: DrillTarget) => void
}) {
  const open = useStore(store)
  if (!open) return null
  const comparisonSql = data?.comparisonSql ?? null
  const comparison = data?.comparison ?? null
  return (
    <SqlDialog
      open
      onOpenChange={store.setOpen}
      title={title}
      description={
        comparisonSql
          ? "The queries behind what is drawn, with this view's filter values, breakdown, narrowings and comparison period written in."
          : "The query behind what is drawn, with this view's filter values, breakdown and narrowings written in."
      }
      sql={data?.sql}
      comparisonSql={comparisonSql}
      comparisonLabel={comparisonSqlLabel(comparison)}
      onNavigate={onNavigate}
    />
  )
}

function activeFilterRefs(widget: WidgetDef, filters: DashboardFilter[], data: ExploreData | undefined) {
  if (data) {
    return {
      grainFilterId: data.widget.grainFilter,
      periodFilterId: data.periodFilterId,
      ignoresFilters: data.widget.ignoresFilters,
    }
  }
  return widgetFilterRefs(widget, filters)
}

function exploredDashboardId(target: RowsBehindTarget): string | undefined {
  return target.kind === 'dashboard' ? target.dashboardId : undefined
}

function ExplorePage({
  target,
  dashboard,
  widget,
  timezone,
  openingPoint,
  backTo,
  onBack,
  onNavigate,
}: ExplorePageProps) {
  const filters = dashboard.filters ?? NO_FILTERS
  const url = useExploreUrl(target, widget.id, ownBreakdown(widget), openingPoint, filters, () =>
    projectToday(timezone),
  )
  useKeymap('view', (event, context) => {
    if (event.key !== 'Escape' || context.typing || context.popupOpen) return false
    onBack()
    return true
  })
  const { cut, explored, answered, settled, error } = useExploreResult(target, widget, filters, url.cut)
  const slowReload = useDelayedFlag(explored.isPlaceholderData, SLOW_RELOAD_DELAY_MS)
  const sqlDialog = useLocalStore(createSqlDialogStore)
  const displayStore = useLocalStore(createExploreDisplayStore)
  const display = useStore(displayStore)
  const data = explored.data
  const effectiveWidget = resolvedWidget(widget, data?.widget)
  const actions = url.actionsFor(activeFilterRefs(effectiveWidget, filters, data))
  const drawn = drawnAs(effectiveWidget, settled.state.type)
  const { point } = settled.state
  useShownToChat(
    exploredDashboardId(target),
    sentFromExplore({ widget: drawn, cut, point, data: answered, currency: dashboard.currency }),
  )
  const askToAdd = useAskToAdd({
    dashboardId: dashboard.id,
    widget: effectiveWidget,
    onOpenDashboard: onNavigate,
  })
  const effectiveAskToAdd = target.kind === 'dashboard' ? askToAdd : undefined
  const copyData = () => {
    if (data?.widget.result) copyText(exploreDataText(effectiveWidget, data))
  }
  const copyLink = () => {
    const href =
      target.kind === 'metric'
        ? urlWithMetricExplore(window.location.href, target.metricId, settled.state).href
        : urlWithExplore(window.location.href, dashboard.id, widget.id, settled.state).href
    copyText(href)
  }

  return (
    <ProjectTimezoneProvider timezone={data?.timezone ?? timezone}>
      <div data-slot="explore-view" className="flex h-full min-h-0 flex-col">
        <ExploreBar
          backTo={backTo}
          onBack={onBack}
          answered={data !== undefined}
          onCopyLink={copyLink}
          onCopyData={copyData}
          onViewSql={sqlDialog.open}
        />
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div className="@container flex min-h-full flex-col">
            <div className={LAYOUT}>
              <div className={cn(GUTTER, 'flex flex-col gap-3 pt-6 [grid-area:header]')}>
                <ExploreHeader widget={effectiveWidget} metricInfo={data?.widget.metricInfo} />
                <StaleLinkNotice
                  dropped={[...url.unreadable, ...settled.dropped]}
                  onDismiss={() => actions.dismissStaleParts(settled.state)}
                />
                {error && (
                  <Alert variant="destructive">
                    <WarningIcon />
                    <AlertDescription>{error.message}</AlertDescription>
                  </Alert>
                )}
              </div>
              {data ? (
                <Explored
                  target={target}
                  dashboard={dashboard}
                  filters={filters}
                  widget={drawn}
                  authoredType={widget.type}
                  data={data}
                  cut={cut}
                  state={settled.state}
                  actions={actions}
                  showRawBehind={display.showRawBehind}
                  onToggleRawBehind={displayStore.setShowRawBehind}
                  onAskToAdd={effectiveAskToAdd}
                  loading={slowReload}
                  onCopyData={copyData}
                  onViewSql={sqlDialog.open}
                />
              ) : (
                !error && <DeferredExploreSkeleton variant="body" />
              )}
            </div>
          </div>
        </div>
      </div>
      <ExploreSqlDialog store={sqlDialog} title={widget.title} data={data} onNavigate={onNavigate} />
    </ProjectTimezoneProvider>
  )
}

function cutControls(filters: DashboardFilter[], data: ExploreData): CutControls {
  const { ignoresFilters, grainFilter } = data.widget
  const ignored = Array.isArray(ignoresFilters) ? new Set(ignoresFilters) : null
  const read =
    ignoresFilters === true
      ? []
      : filters.filter(
          (filter) => data.widget.filters.includes(filter.id) && !(ignored?.has(filter.id) ?? false),
        )
  const grain = read.find((filter) => filter.id === grainFilter)
  const rest = read.filter((filter) => filter !== grain)
  return {
    grain,
    periods: rest.filter((filter) => filter.type === 'date_range'),
    side: rest.filter((filter) => filter.type !== 'date_range'),
  }
}

function useMissingLines(
  type: WidgetType,
  data: ExploreData,
  filters: DashboardFilter[],
  onAskToAdd: AskToAddControl | undefined,
): MissingLine[] {
  const roomToEdit = useRoomToEdit()
  const { ignoresFilters, grainFilter } = data.widget
  return missingControls({ ...data, type, grainFilter, ignoresFilters, filters }).map((missing) => {
    const ask = missing.addable && onAskToAdd
    return { ...missing, askToAdd: ask ? { roomToEdit, ask: () => ask(missing.control) } : undefined }
  })
}

interface ExploredProps {
  target: RowsBehindTarget
  dashboard: DashboardDef
  filters: DashboardFilter[]
  widget: WidgetDef
  authoredType: WidgetType
  data: ExploreData
  cut: ExploreCut
  state: ExploreState
  actions: ExploreUrlActions
  showRawBehind: boolean
  onToggleRawBehind: (show: boolean) => void
  onAskToAdd: AskToAddControl | undefined
  loading: boolean
  onCopyData: () => void
  onViewSql: () => void
}

function Explored({
  target,
  dashboard,
  filters,
  widget,
  authoredType,
  data,
  cut,
  state,
  actions,
  showRawBehind,
  onToggleRawBehind,
  onAskToAdd,
  loading,
  onCopyData,
  onViewSql,
}: ExploredProps) {
  const projectCurrency = useProjectCurrency()
  const controls = cutControls(filters, data)
  const missing = useMissingLines(authoredType, data, filters, onAskToAdd)
  const hoverStore = useLocalStore(createExploreHoverStore)
  const { point } = state
  return (
    <>
      <ExplorePanel
        className="[grid-area:panel]"
        dashboardId={dashboard.id}
        filters={controls.side}
        widget={widget}
        data={data}
        filterState={state.filters}
        narrowings={state.narrowings}
        missing={missing}
        actions={actions}
        showRawBehind={showRawBehind}
        onToggleRawBehind={onToggleRawBehind}
      />
      <div className={cn(GUTTER, 'flex min-w-0 flex-col gap-6 pt-6 pb-8 [grid-area:body]')}>
        <ExploreWidget
          hoverStore={hoverStore}
          onHoverRow={hoverStore.hoverChart}
          dashboard={dashboard}
          filters={filters}
          filterState={state.filters}
          widget={widget}
          data={data}
          actions={actions}
          openPoint={point}
          showRawBehind={showRawBehind}
          loading={loading}
          onCopyData={onCopyData}
          onViewSql={onViewSql}
        />
        <TimeBar
          dashboardId={dashboard.id}
          controls={controls}
          data={data}
          filterState={state.filters}
          actions={actions}
        />
        {point ? (
          <RowsBehind
            target={target}
            cut={cut}
            point={point}
            legs={data.rowsLegs}
            title={pointTitle(point, widget, data.widget.grain)}
            onClose={actions.closePoint}
          />
        ) : (
          <ResultTable
            hoverStore={hoverStore}
            onHoverRow={hoverStore.hoverTable}
            widget={widget}
            data={data}
            currency={dashboard.currency ?? projectCurrency}
          />
        )}
      </div>
    </>
  )
}
