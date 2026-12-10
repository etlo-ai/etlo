import type { Day } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'
import { hashKey } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { RunClock } from '../shared/clock.ts'
import { DASHBOARD_QUERY_CONCURRENCY, mapBounded } from '../shared/concurrency.ts'
import { normalizeIgnoresFilters } from '../shared/ignores-filters.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { WidgetMetricDetails } from '../shared/metrics.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { effectiveWidget, widgetDependencies, widgetDisplay, type ResolvedWidget } from './compile/index.ts'
import { compileForCache } from './dashboards.ts'
import type { CompiledQuery, FilterValues } from './filters.ts'
import { queryBlocks } from './layout.ts'
import { maskedErrors } from './masked-errors.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import { pointsHaveRows } from './rows-behind/index.ts'
import {
  dashboardScope,
  failedWidget,
  type PreparedWidget,
  widgetBindings,
  type WidgetCache,
  type WidgetResult,
} from './widgets.ts'

export interface DashboardStreamWidgetFrame {
  type: 'widget'
  widget: WidgetResult
  cacheKey: string | null
}

interface DashboardStreamDoneFrame {
  type: 'done'
}

interface DashboardStreamErrorFrame {
  type: 'error'
  error: string
}

export type DashboardStreamTailFrame =
  | DashboardStreamWidgetFrame
  | DashboardStreamDoneFrame
  | DashboardStreamErrorFrame

export interface DashboardStreamContext {
  db: Warehouse
  cache: Pick<WidgetCache, 'prepareWidget'>
  clock: RunClock
  mask: MaskSecrets
  fingerprints: ReadonlyMap<string, string>
  metrics?: MetricResolutionContext
}

export interface PlannedDashboardStream {
  widgets: WidgetResult[]
  unchanged: string[]
  cacheKeys: Record<string, string>
  pendingCount: number
  stream: (onFrame: (frame: DashboardStreamTailFrame) => void, signal?: AbortSignal) => Promise<void>
}

interface PendingStreamWidget {
  resolved: ResolvedWidget
  metricDetails: WidgetMetricDetails | null
  today: Day
  prepared: PreparedWidget
  streamKey: string
}

type EvaluatedWidget =
  | { kind: 'failed'; widget: WidgetResult }
  | { kind: 'unchanged'; id: string; key: string }
  | { kind: 'cached'; widget: WidgetResult; key: string }
  | { kind: 'pending'; pending: PendingStreamWidget }

function widgetStreamKey(
  cacheKey: string,
  resolved: ResolvedWidget,
  query: CompiledQuery,
  metricDetails: WidgetMetricDetails | null,
): string {
  const widget = effectiveWidget(resolved)
  return hashKey([
    cacheKey,
    widget.type,
    widget.rows ?? null,
    widget.x ?? null,
    widget.series ?? null,
    widget.breakdowns?.map((entry) => entry.column) ?? null,
    normalizeIgnoresFilters(widget.ignoresFilters),
    widgetBindings(query),
    widgetDisplay(resolved),
    metricDetails ?? null,
  ])
}

function orderByPriority(
  items: readonly PendingStreamWidget[],
  priority: readonly string[],
): PendingStreamWidget[] {
  if (priority.length === 0 || items.length <= 1) return [...items]
  const byId = new Map(items.map((item) => [item.resolved.id, item]))
  const ordered: PendingStreamWidget[] = []
  const picked = new Set<string>()
  for (const id of priority) {
    if (picked.has(id)) continue
    const found = byId.get(id)
    if (!found) continue
    picked.add(id)
    ordered.push(found)
  }
  for (const item of items) {
    if (!picked.has(item.resolved.id)) ordered.push(item)
  }
  return ordered
}

function enrichStreamWidget(
  base: WidgetResult,
  rowsBehind: boolean,
  resolved: ResolvedWidget,
  metricDetails: WidgetMetricDetails | null,
): WidgetResult {
  const display = widgetDisplay(resolved)
  if (!display) return { ...base, rowsBehind }
  return {
    ...base,
    rowsBehind,
    resolved: display,
    ...(metricDetails ? { metricInfo: metricDetails } : {}),
  }
}

async function evaluateWidget(
  context: DashboardStreamContext,
  dashboard: DashboardDef,
  widget: WidgetDef,
  values: FilterValues,
  revisions: ReadonlyMap<string, number>,
  known: Readonly<Record<string, string>>,
): Promise<EvaluatedWidget> {
  const moment = context.clock()
  let compiled
  try {
    compiled = compileForCache(
      widget,
      dashboard.filters,
      values,
      moment.today,
      context.metrics,
      moment.weekStart,
    )
  } catch (error) {
    return { kind: 'failed', widget: failedWidget(widget, errorMessage(error)) }
  }
  const { query, variant, resolved, metricDetails } = compiled
  const prepared = await context.cache.prepareWidget({
    scope: dashboardScope(dashboard.id),
    widget: effectiveWidget(resolved),
    query,
    variant,
    revisions,
    moment,
    dependencies: widgetDependencies(resolved),
  })
  const streamKey = widgetStreamKey(prepared.cacheKey, resolved, query, metricDetails)
  if (known[resolved.id] === streamKey) return { kind: 'unchanged', id: resolved.id, key: streamKey }

  const hit = await prepared.cached()
  if (hit) {
    const rowsBehind = await pointsHaveRows(
      context.db,
      resolved,
      values,
      moment.today,
      hit,
      context.fingerprints,
    )
    return {
      kind: 'cached',
      widget: enrichStreamWidget(hit, rowsBehind, resolved, metricDetails),
      key: streamKey,
    }
  }

  return {
    kind: 'pending',
    pending: {
      resolved,
      metricDetails,
      today: moment.today,
      prepared,
      streamKey,
    },
  }
}

export async function planDashboardStream(
  context: DashboardStreamContext,
  dashboard: DashboardDef,
  values: FilterValues,
  revisions: ReadonlyMap<string, number>,
  priority: readonly string[],
  known: Readonly<Record<string, string>>,
): Promise<PlannedDashboardStream> {
  const evaluated = await Promise.all(
    queryBlocks(dashboard).map((widget) =>
      evaluateWidget(context, dashboard, widget, values, revisions, known),
    ),
  )
  const frame0Widgets: WidgetResult[] = []
  const unchanged: string[] = []
  const cacheKeys: Record<string, string> = {}
  const pending: PendingStreamWidget[] = []
  for (const item of evaluated) {
    switch (item.kind) {
      case 'failed':
        frame0Widgets.push(item.widget)
        break
      case 'unchanged':
        unchanged.push(item.id)
        cacheKeys[item.id] = item.key
        break
      case 'cached':
        frame0Widgets.push(item.widget)
        cacheKeys[item.widget.id] = item.key
        break
      case 'pending':
        pending.push(item.pending)
        break
    }
  }
  const maskedFrame0 = await maskedErrors(frame0Widgets, context.mask)
  const orderedPending = orderByPriority(pending, priority)
  return {
    widgets: maskedFrame0,
    unchanged,
    cacheKeys,
    pendingCount: orderedPending.length,
    stream: (onFrame, signal) => streamPendingWidgets(context, values, orderedPending, onFrame, signal),
  }
}

function isAborted(signal: AbortSignal | undefined) {
  return signal !== undefined && signal.aborted
}

async function runOnePendingWidget(
  context: DashboardStreamContext,
  values: FilterValues,
  pending: PendingStreamWidget,
  signal: AbortSignal | undefined,
): Promise<DashboardStreamWidgetFrame | null> {
  if (isAborted(signal)) return null
  const outcome = await pending.prepared.run(signal)
  if (outcome.kind === 'aborted' || isAborted(signal)) return null
  const rowsBehind = await pointsHaveRows(
    context.db,
    pending.resolved,
    values,
    pending.today,
    outcome.widget,
    context.fingerprints,
  )
  const enriched = enrichStreamWidget(outcome.widget, rowsBehind, pending.resolved, pending.metricDetails)
  const [masked] = await maskedErrors([enriched], context.mask)
  if (isAborted(signal) || !masked) return null
  return {
    type: 'widget',
    widget: masked,
    cacheKey: outcome.cacheable && masked.error === null ? pending.streamKey : null,
  }
}

async function streamPendingWidgets(
  context: DashboardStreamContext,
  values: FilterValues,
  pending: readonly PendingStreamWidget[],
  onFrame: (frame: DashboardStreamTailFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  if (pending.length === 0) {
    if (!isAborted(signal)) onFrame({ type: 'done' })
    return
  }
  let errored = false
  const stopped = () => errored || isAborted(signal)
  const emitOne = async (item: PendingStreamWidget) => {
    if (stopped()) return
    try {
      const frame = await runOnePendingWidget(context, values, item, signal)
      if (frame && !stopped()) onFrame(frame)
    } catch {
      if (stopped()) return
      errored = true
      onFrame({
        type: 'error',
        error: "Couldn't stream widget results because workspace secrets couldn't be read",
      })
    }
  }
  await mapBounded(pending, DASHBOARD_QUERY_CONCURRENCY, emitOne)
  if (!stopped()) onFrame({ type: 'done' })
}
