import { startTransition, useCallback, useRef, type MouseEvent, type ReactNode, type Ref } from 'react'
import { UTC } from '@etlo/calendar'
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query'

import { PageBody } from '~/components/page-body'
import { PageTitle } from '~/components/page-title'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { DashboardIcon, WarningIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Skeleton } from '~/components/ui/skeleton'
import { Spinner } from '~/components/ui/spinner'
import { BlockedModelsNotice } from '~/features/dashboard/blocked-models-notice'
import { dashboardQuery, filterOptionsQuery } from '~/features/dashboard/dashboard-data'
import { DashboardContextPopover } from '~/features/dashboard/dashboard-context-card'
import { ProjectTimezoneProvider } from '~/features/dashboard/filters/project-today'
import {
  DashboardShortcuts,
  FilterHighlightWrap,
  StickyFilterBar,
  useFilterHover,
} from '~/features/dashboard/filters/dashboard-filter-chrome'
import { needsFilterOptionLabels, shownFilters } from '~/features/dashboard/filters/filter-reading'
import { resolvedGrain } from '~/features/dashboard/filters/grain'
import {
  noteDisplayedDashboard,
  snapshotFilterState,
  streamDashboardIntoCache,
  visibleBlockIds,
} from '~/features/dashboard/dashboard-stream'
import {
  SKELETON_DELAY_MS,
  useDashboardSwitch,
  useSkeletonDelay,
} from '~/features/dashboard/use-dashboard-switch'
import { DashboardUrlSync, useDashboardUrl } from '~/features/dashboard/use-dashboard-url'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useProjectCurrency } from '~/lib/project'
import { isWidget, toBlockLayout } from '~/features/dashboard/blocks'
import { DashboardDocument, type DragHandle } from '~/features/dashboard/dashboard-document'
import { ReadOnlyTextBlock, type TextActivationCoords } from '~/features/dashboard/text/read-only-text-block'
import { dimsOnSlowReload } from '~/features/dashboard/text/live-value'
import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import { LiveValueDashboardProvider } from '~/features/dashboard/text/live-value-context'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import { dashboardColors } from '~/features/dashboard/widgets/synced-colors'
import { Widget } from '~/features/dashboard/widgets/widget'
import { canvasResult, EditorBlock } from '~/features/dashboard-editor/editor-block'
import { editorFilterBar } from '~/features/dashboard-editor/canvas/editor-filter-bar'
import { useDashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { useRoomToEdit } from '~/features/shell/editor-column'
import { type DashboardFilter, type ExplorePoint, type TextBlockDef } from '~/lib/engine'
import { canEdit, useMe } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'
import { deferredComponent } from '~/lib/deferred-component'
import { useTabActive } from '~/lib/tab-active'

const EditorChrome = deferredComponent(() =>
  import('~/features/dashboard-editor/dashboard-editor').then((m) => m.EditorChrome),
)
function TextBlockLoadingFallback({ block }: { block: TextBlockDef }) {
  return <ReadOnlyTextBlock block={block} />
}

const TextBlock = deferredComponent(
  () => import('~/features/dashboard/text/text-block').then((m) => m.TextBlock),
  { fallback: TextBlockLoadingFallback },
)

interface TextActivationState {
  readonly activated: boolean
  readonly coords: TextActivationCoords | null
}

function createTextActivateStore() {
  return createStore<TextActivationState, { activate: (coords: TextActivationCoords | null) => void }>(
    { activated: false, coords: null },
    (_read, publish) => ({
      activate: (coords) => publish({ activated: true, coords }),
    }),
  )
}

function DashboardTextBlock({
  dashboardId,
  block,
  handle,
  editing,
  mayEdit,
  onEdit,
}: {
  dashboardId: string
  block: TextBlockDef
  handle?: DragHandle
  editing: boolean
  mayEdit: boolean
  onEdit?: (markdown: string) => void
}) {
  const activeStore = useLocalStore(createTextActivateStore)
  const { activated, coords } = useStore(activeStore)
  if (!editing && !activated) {
    return <ReadOnlyTextBlock block={block} onActivate={mayEdit ? activeStore.activate : undefined} />
  }
  return (
    <TextBlock
      block={block}
      handle={handle}
      dashboardId={dashboardId}
      autoFocus={activated && !editing}
      focusCoords={coords}
      onEdit={onEdit}
    />
  )
}

const PAGE_LEFT =
  'max(0px, min(calc((100% + var(--edit-column-offset, 0px) - 64rem) / 2), calc(100% - 64rem)))'

function DeferredDashboardSkeleton({ delayMs }: { delayMs: number }) {
  const show = useSkeletonDelay(delayMs)
  if (!show) return null
  return (
    <div className="grid grid-cols-12 content-start gap-4">
      {Array.from({ length: 4 }, (_, i) => (
        <Skeleton key={i} className="col-span-6 h-38 md:col-span-3" />
      ))}
      <Skeleton className="col-span-12 h-108" />
    </div>
  )
}

interface DashboardViewProps {
  id: string
  title?: string
  onNavigate: (target: DrillTarget) => void
  onOpenDashboard?: (id: string) => void
}

export function DashboardView({ id, title, onNavigate, onOpenDashboard }: DashboardViewProps) {
  const { shownId, switching, skeletonImmediate } = useDashboardSwitch(id)
  // React: without the key one DashboardPage serves every dashboard, carrying edit mode and filters to the next.
  return (
    <DashboardPage
      key={shownId}
      id={shownId}
      fallbackTitle={shownId === id ? title : undefined}
      switching={switching}
      skeletonDelayMs={skeletonImmediate ? 0 : SKELETON_DELAY_MS}
      onNavigate={onNavigate}
      onOpenDashboard={onOpenDashboard}
    />
  )
}

const NO_FILTERS: DashboardFilter[] = []

interface DashboardShellProps {
  ref?: Ref<HTMLDivElement>
  inert: boolean
  onClick?: (event: MouseEvent<HTMLDivElement>) => void
  header?: ReactNode
  stickyBar?: ReactNode
  children: ReactNode
}

function DashboardShell({ ref, inert, onClick, header, stickyBar, children }: DashboardShellProps) {
  if (!stickyBar) {
    return (
      // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the pointer's way to clear the selection; Escape is the keyboard's (dashboard-editor.tsx)
      <div
        ref={ref}
        className="min-h-full"
        style={{ paddingLeft: PAGE_LEFT }}
        inert={inert}
        onClick={onClick}
      >
        <PageBody className="mx-0 px-8 py-8">
          {header}
          {children}
        </PageBody>
      </div>
    )
  }
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- the pointer's way to clear the selection; Escape is the keyboard's (dashboard-editor.tsx)
    <div ref={ref} className="min-h-full" inert={inert} onClick={onClick}>
      {header && (
        <div style={{ paddingLeft: PAGE_LEFT }}>
          <PageBody className="mx-0 px-8 pt-8 pb-6">{header}</PageBody>
        </div>
      )}
      {stickyBar}
      <div style={{ paddingLeft: PAGE_LEFT }}>
        <PageBody className="mx-0 px-8 pt-6 pb-8">{children}</PageBody>
      </div>
    </div>
  )
}

interface DashboardPageProps {
  id: string
  fallbackTitle?: string
  switching: boolean
  skeletonDelayMs: number
  onNavigate: (target: DrillTarget) => void
  onOpenDashboard?: (id: string) => void
}

function DashboardPage({
  id,
  fallbackTitle,
  switching,
  skeletonDelayMs,
  onNavigate,
  onOpenDashboard,
}: DashboardPageProps) {
  const projectCurrency = useProjectCurrency()
  const tabActive = useTabActive()
  const {
    filterState,
    filterStateStore,
    editMode,
    urlStore,
    replaceFilters,
    applyFilter,
    clearFilter,
    drillInto,
    setEditMode,
  } = useDashboardUrl(id, tabActive)
  const urlSync = tabActive && <DashboardUrlSync id={id} store={urlStore} />
  const queryClient = useQueryClient()
  const pageRef = useRef<HTMLDivElement>(null)
  const query = dashboardQuery(id, filterState)
  const { data, error, isPending, isPlaceholderData, isFetching, refetch } = useQuery({
    ...query,
    // oxlint: react/refs refuses a ref passed to a function during render, so queryFn reads pageRef here instead of inside dashboardQuery.
    queryFn: ({ signal }) =>
      streamDashboardIntoCache({
        id,
        filterState,
        queryClient,
        queryKey: query.queryKey,
        priority: visibleBlockIds(pageRef.current),
        hasDisplayedData: pageRef.current !== null,
        signal,
      }),
    placeholderData: keepPreviousData,
    structuralSharing: false,
  })
  // oxlint-disable-next-line etlo/no-manual-memo -- Widget's memo keys on onExplore's identity across filter shifts, including in tests without the React Compiler
  const handleExplore = useCallback(
    (widgetId: string, point?: ExplorePoint) =>
      onNavigate({ kind: 'explore', dashboardId: id, widgetId, point }),
    [id, onNavigate],
  )

  const me = useMe()
  const mayEdit = me.data !== undefined && canEdit(me.data.role)
  const roomToEdit = useRoomToEdit()
  const editorOn = tabActive && editMode && mayEdit && roomToEdit
  const startEditing = () => startTransition(() => setEditMode(true))
  const editor = useDashboardEditor({
    id,
    active: editorOn,
    filterState,
    onExit: () => setEditMode(false),
    onFilterDefault: clearFilter,
  })
  const reloading = editorOn ? editor.running : isPlaceholderData || (isFetching && data !== undefined)
  const slowReload = useDelayedFlag(reloading, 300)
  const filterHover = useFilterHover()
  const shownDefinition = (editorOn && editor.definition) || data?.dashboard
  const shownFilterDefs = shownDefinition ? (shownDefinition.filters ?? NO_FILTERS) : 'loading'
  const filterOptions = useQuery(filterOptionsQuery(id, shownFilterDefs, filterState, queryClient))
  const waitingForData =
    isPending ||
    !data ||
    (filterOptions.isLoading &&
      shownFilterDefs !== 'loading' &&
      needsFilterOptionLabels(shownFilterDefs, filterState))

  if (error && !data) {
    return (
      <>
        {urlSync}
        <Empty inert={switching}>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <DashboardIcon />
            </EmptyMedia>
            <EmptyTitle>Couldn't load dashboard</EmptyTitle>
            <EmptyDescription>{error.message}</EmptyDescription>
          </EmptyHeader>
          {Object.keys(filterState).length > 0 ? (
            <Button variant="outline" onClick={() => replaceFilters({})}>
              Reset filters
            </Button>
          ) : (
            <Button variant="outline" onClick={() => void refetch()}>
              Retry
            </Button>
          )}
        </Empty>
      </>
    )
  }

  if (waitingForData) {
    return (
      <ProjectTimezoneProvider timezone={data?.timezone ?? UTC}>
        {urlSync}
        <DashboardShell inert={switching}>
          <div className="mb-2">
            {fallbackTitle ? <PageTitle>{fallbackTitle}</PageTitle> : <Skeleton className="h-9 w-72" />}
          </div>
          <DeferredDashboardSkeleton delayMs={skeletonDelayMs} />
        </DashboardShell>
      </ProjectTimezoneProvider>
    )
  }

  const { sources, blockedModels } = data
  const dashboard = (editorOn && editor.definition) || data.dashboard
  const widgets = (editorOn && editor.widgets) || data.widgets
  const filterProblems = (editorOn && editor.filterProblems) || data.filterProblems
  const filterCapabilities = (editorOn && editor.filterCapabilities) || data.filterCapabilities
  // React: memo(Widget) compares props with Object.is, so one shared empty array avoids re-rendering widgets when a dashboard has no filters.
  const filters = dashboard.filters ?? NO_FILTERS
  const editing = editorOn && !editor.preview
  const draftLoaded = editor.definition !== undefined
  const movable = editing && draftLoaded
  const grain = resolvedGrain(widgets)
  const liveFilterState =
    !editorOn && isPlaceholderData ? (snapshotFilterState(data) ?? filterState) : filterState
  const currency = dashboard.currency ?? projectCurrency
  const resultsById = new Map(widgets.map((result) => [result.id, result]))
  const colors = dashboardColors(dashboard, resultsById)
  const liveValues = {
    blocks: dashboard.blocks.map((block) =>
      isWidget(block) ? resolvedWidget(block, resultsById.get(block.id)) : block,
    ),
    results: widgets,
    currency,
    filters: shownFilters(filters, liveFilterState, filterOptions.data, grain, filterProblems),
    slowReload,
  }

  const filterBar = filters.length > 0 && (
    <StickyFilterBar
      dashboardId={id}
      filters={filters}
      state={filterState}
      onChange={replaceFilters}
      resolvedGrain={grain}
      problems={filterProblems}
      filterCapabilities={filterCapabilities}
      edit={editing ? editorFilterBar(editor) : undefined}
      filterHover={editing ? undefined : filterHover.handlers}
      insetStyle={editing ? undefined : { paddingLeft: PAGE_LEFT }}
    />
  )

  return (
    <ProjectTimezoneProvider timezone={data.timezone}>
      {urlSync}
      <LiveValueDashboardProvider value={liveValues}>
        <DashboardShortcuts
          active={!editorOn}
          filters={filters}
          filterState={filterState}
          onChange={replaceFilters}
        />
        <DashboardShell
          ref={(node) => {
            pageRef.current = node
            if (node && !isPlaceholderData) noteDisplayedDashboard(queryClient, id, data, filterState)
          }}
          inert={switching}
          onClick={(event) => {
            // React: clicks inside portals rendered by EditorChrome (Settings, toolbar) bubble here through the React tree, so currentTarget.contains keeps them from clearing selection.
            const target = event.target as HTMLElement
            const onPage =
              event.currentTarget.contains(target) &&
              !target.closest('[data-editor-block], [data-editor-filter]')
            if (editing && onPage) editor.select({ kind: 'dashboard' })
          }}
          header={
            <>
              {editorOn ? (
                <EditorChrome editor={editor} inert={switching} syncedColors={colors?.synced} />
              ) : (
                <DashboardContextPopover
                  dashboardId={id}
                  dashboardTitle={dashboard.title}
                  sources={sources}
                  mayEdit={mayEdit}
                  roomToEdit={roomToEdit}
                  editMode={editMode}
                  inert={switching}
                  onEdit={startEditing}
                  onPreloadEditor={() => void EditorChrome.preload()}
                  onOpenDashboard={onOpenDashboard}
                />
              )}
              <div className="mb-2 flex flex-col gap-3">
                <PageTitle description={dashboard.description}>
                  <span className="relative">
                    {dashboard.title}
                    {slowReload && (
                      <Spinner className="text-muted-foreground absolute bottom-1.5 -right-8 size-5" />
                    )}
                  </span>
                </PageTitle>
                <BlockedModelsNotice models={blockedModels} onNavigate={onNavigate} />
              </div>
              {editing && filterBar}
            </>
          }
          stickyBar={!editing ? filterBar : undefined}
        >
          {error && (
            <Alert variant="destructive" role="alert">
              <WarningIcon />
              <AlertDescription>{error.message}</AlertDescription>
            </Alert>
          )}

          <DashboardDocument
            blocks={dashboard.blocks}
            layout={toBlockLayout(dashboard.blocks)}
            editing={movable}
            onLayoutChange={editor.updateLayout}
          >
            {(block, handle) => {
              const editorFrame = editing ? editor : undefined
              if (!isWidget(block)) {
                return (
                  <EditorBlock editor={editorFrame} block={block}>
                    <DashboardTextBlock
                      block={block}
                      handle={handle}
                      dashboardId={id}
                      editing={editing}
                      mayEdit={mayEdit}
                      onEdit={editing ? (markdown) => editor.updateText(block.id, markdown) : undefined}
                    />
                  </EditorBlock>
                )
              }
              const result = resultsById.get(block.id)
              const shownResult = editorOn ? canvasResult(result) : result
              return (
                <EditorBlock editor={editorFrame} block={block}>
                  <FilterHighlightWrap
                    store={filterHover.store}
                    enabled={!editing}
                    widget={block}
                    data={shownResult}
                  >
                    <Widget
                      widget={block}
                      data={shownResult}
                      currency={currency}
                      syncedColors={colors?.synced}
                      pinnedColors={colors?.pinned}
                      handle={handle}
                      loading={slowReload && dimsOnSlowReload(result)}
                      dashboardId={id}
                      filters={filters}
                      filterCapabilities={filterCapabilities}
                      filterStateStore={filterStateStore}
                      filterOptions={filterOptions.data}
                      onFilter={applyFilter}
                      onDrill={drillInto}
                      onNavigate={onNavigate}
                      onExplore={handleExplore}
                      inEditor={editorOn}
                    />
                  </FilterHighlightWrap>
                </EditorBlock>
              )
            }}
          </DashboardDocument>
        </DashboardShell>
      </LiveValueDashboardProvider>
    </ProjectTimezoneProvider>
  )
}
