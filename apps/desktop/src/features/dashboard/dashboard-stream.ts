import { replaceEqualDeep, type QueryClient } from '@tanstack/react-query'
import { isWidget } from '~/features/dashboard/blocks'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { BLOCK_ID_ATTRIBUTE } from '~/features/dashboard/text/live-value-go-to'
import { scheduleAnimationFrame } from '~/lib/browser'
import {
  client,
  type DashboardData,
  type DashboardStreamFrame,
  type DashboardStreamMetaFrame,
  type DashboardStreamWidgetFrame,
  type WidgetData,
} from '~/lib/engine'

interface StreamCacheState {
  lastSaved: DashboardData | undefined
  lastCacheKeys: Record<string, string>
}

const streamCacheStates = new WeakMap<QueryClient, Map<string, StreamCacheState>>()
const snapshotCacheKeys = new WeakMap<DashboardData, Record<string, string>>()
const snapshotFilterStates = new WeakMap<DashboardData, FilterState>()

export function snapshotFilterState(data: DashboardData): FilterState | undefined {
  return snapshotFilterStates.get(data)
}

export function copySnapshotMetadata(from: DashboardData, to: DashboardData): void {
  const keys = snapshotCacheKeys.get(from)
  if (keys !== undefined) snapshotCacheKeys.set(to, keys)
  const filterState = snapshotFilterStates.get(from)
  if (filterState !== undefined) snapshotFilterStates.set(to, filterState)
}

function streamCacheState(queryClient: QueryClient, id: string): StreamCacheState {
  let byDashboard = streamCacheStates.get(queryClient)
  if (!byDashboard) {
    byDashboard = new Map()
    streamCacheStates.set(queryClient, byDashboard)
  }
  let state = byDashboard.get(id)
  if (!state) {
    state = { lastSaved: undefined, lastCacheKeys: {} }
    byDashboard.set(id, state)
  }
  return state
}

export function noteDisplayedDashboard(
  queryClient: QueryClient,
  id: string,
  data: DashboardData,
  filterState: FilterState,
): void {
  if (data.dashboard.id !== id) return
  if (!snapshotFilterStates.has(data)) {
    snapshotFilterStates.set(data, filterState)
  }
  const state = streamCacheState(queryClient, id)
  if (state.lastSaved === data) return
  state.lastSaved = data
  state.lastCacheKeys = { ...snapshotCacheKeys.get(data) }
}

export interface StreamIntoCacheOptions {
  id: string
  filterState: FilterState
  queryClient: QueryClient
  queryKey: readonly unknown[]
  priority: readonly string[]
  hasDisplayedData: boolean
  signal?: AbortSignal
  stream?: typeof client.streamDashboard
  scheduleFlush?: (flush: () => void) => () => void
}

function defaultViewportHeight() {
  return typeof window === 'undefined' ? 0 : window.innerHeight
}

function isRectVisible(rect: DOMRect, viewportHeight: number) {
  if (rect.height === 0 && rect.width === 0) return false
  return rect.bottom > 0 && rect.top < viewportHeight
}

export function visibleBlockIds(
  root: ParentNode | null | undefined,
  viewportHeight = defaultViewportHeight(),
): string[] {
  if (!root || viewportHeight <= 0) return []
  const visible: { id: string; top: number; left: number }[] = []
  for (const element of root.querySelectorAll<HTMLElement>(`[${BLOCK_ID_ATTRIBUTE}]`)) {
    const id = element.getAttribute(BLOCK_ID_ATTRIBUTE)
    const rect = element.getBoundingClientRect()
    if (id && isRectVisible(rect, viewportHeight)) {
      visible.push({ id, top: rect.top, left: rect.left })
    }
  }
  visible.sort((a, b) => a.top - b.top || a.left - b.left)
  return visible.map((entry) => entry.id)
}

interface WorkingStream {
  meta: Omit<DashboardData, 'widgets'> | undefined
  blockOrder: string[]
  widgetsById: Map<string, WidgetData>
  cacheKeys: Record<string, string>
  dirty: boolean
  wrotePartial: boolean
  completed: boolean
  streamError: string | null
}

function createWorkingStream(): WorkingStream {
  return {
    meta: undefined,
    blockOrder: [],
    widgetsById: new Map(),
    cacheKeys: {},
    dirty: false,
    wrotePartial: false,
    completed: false,
    streamError: null,
  }
}

function orderedWidgets(blockOrder: readonly string[], widgetsById: ReadonlyMap<string, WidgetData>) {
  const ordered: WidgetData[] = []
  for (const id of blockOrder) {
    const widget = widgetsById.get(id)
    if (widget) ordered.push(widget)
  }
  return ordered
}

function seedFromPrevious(
  working: WorkingStream,
  previous: DashboardData | undefined,
  dashboardId: string,
  known: Readonly<Record<string, string>>,
  blockSet: ReadonlySet<string>,
) {
  if (!previous || previous.dashboard.id !== dashboardId) return
  for (const widget of previous.widgets) {
    if (blockSet.has(widget.id)) working.widgetsById.set(widget.id, widget)
  }
  for (const [widgetId, key] of Object.entries(known)) {
    if (blockSet.has(widgetId)) working.cacheKeys[widgetId] = key
  }
}

function mergeWidgetEntry(working: WorkingStream, widget: WidgetData, key: string | null | undefined) {
  const prev = working.widgetsById.get(widget.id)
  working.widgetsById.set(widget.id, prev ? replaceEqualDeep(prev, widget) : widget)
  if (key && widget.error === null) working.cacheKeys[widget.id] = key
  else delete working.cacheKeys[widget.id]
}

function metaChanged(previous: DashboardData, meta: Omit<DashboardData, 'widgets'>): boolean {
  return (
    meta.dashboard !== previous.dashboard ||
    meta.filterProblems !== previous.filterProblems ||
    meta.filterCapabilities !== previous.filterCapabilities ||
    meta.sources !== previous.sources ||
    meta.tables !== previous.tables ||
    meta.blockedModels !== previous.blockedModels ||
    meta.head !== previous.head ||
    meta.timezone !== previous.timezone
  )
}

function shareMeta(
  previous: DashboardData | undefined,
  frame: DashboardStreamMetaFrame,
): Omit<DashboardData, 'widgets'> {
  if (!previous || previous.dashboard.id !== frame.dashboard.id) {
    return {
      dashboard: frame.dashboard,
      filterProblems: frame.filterProblems,
      filterCapabilities: frame.filterCapabilities,
      sources: frame.sources,
      tables: frame.tables,
      blockedModels: frame.blockedModels,
      head: frame.head,
      timezone: frame.timezone,
    }
  }
  return {
    dashboard: replaceEqualDeep(previous.dashboard, frame.dashboard),
    filterProblems: replaceEqualDeep(previous.filterProblems, frame.filterProblems),
    filterCapabilities: replaceEqualDeep(previous.filterCapabilities, frame.filterCapabilities),
    sources: replaceEqualDeep(previous.sources, frame.sources),
    tables: replaceEqualDeep(previous.tables, frame.tables),
    blockedModels: replaceEqualDeep(previous.blockedModels, frame.blockedModels),
    head: frame.head,
    timezone: frame.timezone,
  }
}

function seedableWidgetIds(
  blockSet: ReadonlySet<string>,
  unchanged: readonly string[],
  keepAllPrevious: boolean,
): ReadonlySet<string> {
  if (keepAllPrevious) return blockSet
  const unchangedInBlock = new Set<string>()
  for (const id of unchanged) {
    if (blockSet.has(id)) unchangedInBlock.add(id)
  }
  return unchangedInBlock
}

type MetaFrameChange = 'changed' | 'unchanged'

function applyMetaFrame(
  working: WorkingStream,
  frame: DashboardStreamMetaFrame,
  previous: DashboardData | undefined,
  known: Readonly<Record<string, string>>,
  keepAllPrevious: boolean,
): MetaFrameChange {
  working.blockOrder = frame.dashboard.blocks.filter(isWidget).map((block) => block.id)
  const blockSet = new Set(working.blockOrder)
  working.widgetsById.clear()
  working.cacheKeys = {}

  seedFromPrevious(
    working,
    previous,
    frame.dashboard.id,
    known,
    seedableWidgetIds(blockSet, frame.unchanged, keepAllPrevious),
  )

  for (const widgetId of frame.unchanged) {
    const key = frame.cacheKeys[widgetId]
    if (key !== undefined) working.cacheKeys[widgetId] = key
  }

  for (const widget of frame.widgets) {
    mergeWidgetEntry(working, widget, frame.cacheKeys[widget.id])
  }

  const meta = shareMeta(previous, frame)
  working.meta = meta

  if (!previous || previous.dashboard.id !== frame.dashboard.id || frame.widgets.length > 0) return 'changed'
  if (working.widgetsById.size !== previous.widgets.length) return 'changed'
  return metaChanged(previous, meta) ? 'changed' : 'unchanged'
}

function applyWidgetFrame(working: WorkingStream, frame: DashboardStreamWidgetFrame) {
  mergeWidgetEntry(working, frame.widget, frame.cacheKey)
  working.dirty = true
}

function buildSnapshot(working: WorkingStream): DashboardData | undefined {
  if (!working.meta) return undefined
  return { ...working.meta, widgets: orderedWidgets(working.blockOrder, working.widgetsById) }
}

function resolveFinalSnapshot(
  working: WorkingStream,
  latestCommitted: DashboardData | undefined,
): DashboardData {
  if (working.streamError !== null) throw new Error(working.streamError)
  if (!working.completed) {
    throw new Error('Dashboard stream ended before completing. Reload the dashboard to try again.')
  }
  const final = working.dirty ? buildSnapshot(working) : (latestCommitted ?? buildSnapshot(working))
  if (!final) {
    throw new Error('Dashboard stream ended without dashboard metadata. Reload the dashboard to try again.')
  }
  return final
}

function cleanupPartialCache(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  priorCachedData: DashboardData | undefined,
  latestCommitted: DashboardData | undefined,
) {
  if (latestCommitted === undefined) return
  if (queryClient.getQueryData<DashboardData>(queryKey) !== latestCommitted) return
  if (priorCachedData !== undefined) {
    queryClient.setQueryData(queryKey, priorCachedData)
    return
  }
  const query = queryClient.getQueryCache().find({ queryKey, exact: true })
  if (!query || query.getObserversCount() === 0) {
    queryClient.removeQueries({ queryKey, exact: true })
    return
  }
  query.setState({ data: undefined, dataUpdatedAt: 0, status: 'pending' })
}

const MAX_KNOWN_ENTRIES = 200

function knownForDashboard(state: StreamCacheState, id: string): Record<string, string> {
  if (state.lastSaved?.dashboard.id !== id) return {}
  const entries = Object.entries(state.lastCacheKeys)
  if (entries.length <= MAX_KNOWN_ENTRIES) return { ...state.lastCacheKeys }
  return Object.fromEntries(entries.slice(0, MAX_KNOWN_ENTRIES))
}

export async function streamDashboardIntoCache({
  id,
  filterState,
  queryClient,
  queryKey,
  priority,
  hasDisplayedData,
  signal,
  stream = client.streamDashboard,
  scheduleFlush = scheduleAnimationFrame,
}: StreamIntoCacheOptions): Promise<DashboardData> {
  const state = streamCacheState(queryClient, id)
  const priorCachedData = queryClient.getQueryData<DashboardData>(queryKey)
  const canDeferMetaCommit = priorCachedData !== undefined || hasDisplayedData
  const previous = state.lastSaved
  const known = knownForDashboard(state, id)
  const working = createWorkingStream()
  let cancelScheduled: (() => void) | null = null
  let latestCommitted: DashboardData | undefined

  const isAborted = () => signal !== undefined && signal.aborted

  const cancelPendingFlush = () => {
    if (!cancelScheduled) return
    cancelScheduled()
    cancelScheduled = null
  }

  const commit = () => {
    if (isAborted()) return
    const snapshot = buildSnapshot(working)
    if (!snapshot) return
    working.wrotePartial = true
    working.dirty = false
    const nextCacheKeys = { ...working.cacheKeys }
    snapshotCacheKeys.set(snapshot, nextCacheKeys)
    snapshotFilterStates.set(snapshot, filterState)
    state.lastSaved = snapshot
    state.lastCacheKeys = nextCacheKeys
    latestCommitted = queryClient.setQueryData<DashboardData>(queryKey, snapshot)
  }

  const scheduleCommit = () => {
    if (cancelScheduled !== null) return
    let ran = false
    const cancel = scheduleFlush(() => {
      ran = true
      cancelScheduled = null
      if (working.dirty) commit()
    })
    if (!ran) cancelScheduled = cancel
  }

  const onFrame = (frame: DashboardStreamFrame) => {
    if (isAborted()) return
    switch (frame.type) {
      case 'meta': {
        const metaChange = applyMetaFrame(working, frame, previous, known, canDeferMetaCommit)
        cancelPendingFlush()
        if (metaChange === 'changed' || !canDeferMetaCommit) commit()
        else working.dirty = true
        break
      }
      case 'widget':
        applyWidgetFrame(working, frame)
        scheduleCommit()
        break
      case 'done':
        working.completed = true
        cancelPendingFlush()
        break
      case 'error':
        working.streamError = frame.error
        break
    }
  }

  try {
    await stream(id, filterState, { priority, known, signal, onFrame })
    cancelPendingFlush()
    const final = resolveFinalSnapshot(working, latestCommitted)
    const finalCacheKeys = { ...working.cacheKeys }
    snapshotCacheKeys.set(final, finalCacheKeys)
    snapshotFilterStates.set(final, filterState)
    state.lastSaved = final
    state.lastCacheKeys = finalCacheKeys
    working.dirty = false
    return final
  } finally {
    cancelPendingFlush()
    if (!working.completed && working.wrotePartial) {
      cleanupPartialCache(queryClient, queryKey, priorCachedData, latestCommitted)
    }
  }
}
