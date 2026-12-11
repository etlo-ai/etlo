import type { Revisions } from '../db/revisions.ts'
import type { Warehouse } from '../db/warehouse.ts'
import type { MetricResolutionContext } from '../metrics/index.ts'
import type { ModelRuntime } from '../models/model-runtime.ts'
import type { RunClock } from '../shared/clock.ts'
import type { MaskSecrets } from '../shared/masking.ts'
import type { DashboardDef } from '../shared/types.ts'
import { resolveDashboardDependencies } from './dashboard-deps.ts'
import { type DashboardStreamTailFrame, planDashboardStream } from './dashboard-stream.ts'
import type { FilterValues } from './filters.ts'
import { canCacheFrame0, type DashboardStreamCache } from './stream-plan-cache.ts'
import type { WidgetCache, WidgetResult } from './widgets.ts'

export const DEFAULT_PREWARM_DELAY_MS = 400

export function prewarmTargetKey(dashboardId: string, values: FilterValues): string {
  return `${dashboardId}\0${JSON.stringify(values)}`
}

function allTimePrewarmValues(dashboard: DashboardDef, values: FilterValues): FilterValues | null {
  const filters = dashboard.filters ?? []
  const dateFilter = filters.find((filter) => filter.type === 'date_range')
  if (!dateFilter) return null
  const active = Object.hasOwn(values, dateFilter.id) ? values[dateFilter.id] : dateFilter.default
  if (active === 'all_time') return null
  const next: FilterValues = {}
  for (const filter of filters) {
    if (filter.id === dateFilter.id) next[filter.id] = 'all_time'
    else if (Object.hasOwn(values, filter.id)) next[filter.id] = values[filter.id]
  }
  return next
}

export interface DashboardPrewarmerDeps {
  db: Warehouse
  cache: WidgetCache
  streamCache: DashboardStreamCache
  revisions: Revisions
  clock: RunClock
  models: ModelRuntime
  metricContextForDashboard: (dashboard: DashboardDef) => Promise<MetricResolutionContext | undefined>
  streamSnapshotKey: (dashboard: DashboardDef, values: FilterValues, stateTag: string) => Promise<string>
  isBusy: () => boolean
  isClosing: () => boolean
  delayMs: number | null
}

function snapshotScopeWithoutCacheVersion(key: string): string {
  const parts = key.split('\0')
  if (parts.length > 3) parts[3] = ''
  return parts.join('\0')
}

export class DashboardPrewarmer {
  private timer: ReturnType<typeof setTimeout> | null = null
  private abort: AbortController | null = null
  private target: string | null = null
  private running: Promise<void> | null = null

  constructor(private readonly deps: DashboardPrewarmerDeps) {}

  cancel(keepTargetKey?: string) {
    if (keepTargetKey !== undefined && this.target === keepTargetKey) {
      this.clearTimer()
      return
    }
    this.clearTimer()
    if (this.abort !== null) {
      this.abort.abort()
      this.abort = null
    }
    this.target = null
  }

  schedule(dashboard: DashboardDef, values: FilterValues, mask: MaskSecrets) {
    if (this.deps.isClosing() || this.deps.isBusy() || this.deps.delayMs === null) return
    const targetValues = allTimePrewarmValues(dashboard, values)
    if (targetValues === null) return
    const targetKey = prewarmTargetKey(dashboard.id, targetValues)
    if (this.target === targetKey) return
    this.cancel()
    this.target = targetKey
    const timer = setTimeout(() => {
      if (this.timer === timer) this.timer = null
      this.launch(dashboard, targetValues, targetKey, mask)
    }, this.deps.delayMs)
    timer.unref?.()
    this.timer = timer
  }

  async close(): Promise<void> {
    this.cancel()
    if (this.running !== null) await Promise.allSettled([this.running])
  }

  private clearTimer() {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
    if (this.abort === null) this.target = null
  }

  private launch(dashboard: DashboardDef, values: FilterValues, targetKey: string, mask: MaskSecrets) {
    if (this.deps.isClosing() || this.deps.isBusy() || this.target !== targetKey) return
    const controller = new AbortController()
    this.abort = controller
    this.running = this.execute(dashboard, values, mask, controller.signal).finally(() => {
      if (this.abort === controller) {
        this.abort = null
        this.target = null
        this.running = null
      }
    })
  }

  private stopped(signal: AbortSignal): boolean {
    return this.deps.isClosing() || this.deps.isBusy() || signal.aborted
  }

  private isStaleSnapshot(signal: AbortSignal, versionBefore: number): boolean {
    return signal.aborted || this.deps.isClosing() || this.deps.revisions.version !== versionBefore
  }

  private async storeSnapshot(
    keyBefore: string,
    values: FilterValues,
    versionBefore: number,
    dashboard: DashboardDef,
    revisions: ReadonlyMap<string, number>,
    metrics: MetricResolutionContext | undefined,
    collected: { complete: boolean; widgets: WidgetResult[]; cacheKeys: Record<string, string> },
    signal: AbortSignal,
  ): Promise<void> {
    if (
      !collected.complete ||
      this.isStaleSnapshot(signal, versionBefore) ||
      !canCacheFrame0(collected.widgets)
    ) {
      return
    }
    const dependencies = await resolveDashboardDependencies(
      this.deps.db,
      this.deps.models.statuses,
      dashboard,
      [...revisions.keys()],
      async () => metrics?.metricsById ?? new Map(),
    )
    if (this.isStaleSnapshot(signal, versionBefore)) return
    const liveKey = await this.deps.streamSnapshotKey(dashboard, values, `live:${versionBefore}`)
    if (
      this.isStaleSnapshot(signal, versionBefore) ||
      snapshotScopeWithoutCacheVersion(liveKey) !== snapshotScopeWithoutCacheVersion(keyBefore)
    ) {
      return
    }
    this.deps.streamCache.setSnapshot(liveKey, {
      snapshotKey: liveKey,
      widgets: collected.widgets,
      cacheKeys: collected.cacheKeys,
      dependencies,
    })
  }

  private async execute(
    dashboard: DashboardDef,
    values: FilterValues,
    mask: MaskSecrets,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      if (this.stopped(signal)) return
      const versionBefore = this.deps.revisions.version
      const liveKey = await this.deps.streamSnapshotKey(dashboard, values, `live:${versionBefore}`)
      if (this.stopped(signal) || this.deps.streamCache.getSnapshot(liveKey)) return
      const [{ revisions, fingerprints }, metrics] = await Promise.all([
        this.deps.revisions.snapshot(),
        this.deps.metricContextForDashboard(dashboard),
      ])
      if (this.stopped(signal)) return
      const context = {
        db: this.deps.db,
        cache: this.deps.cache,
        clock: this.deps.clock,
        mask,
        fingerprints,
        metrics,
      }
      const plan = await planDashboardStream(context, dashboard, values, revisions, [], {})
      if (signal.aborted || this.deps.isClosing()) return
      const collected = await collectStreamFrames(plan, signal)
      await this.storeSnapshot(
        liveKey,
        values,
        versionBefore,
        dashboard,
        revisions,
        metrics,
        collected,
        signal,
      )
    } catch {
      return
    }
  }
}

async function collectStreamFrames(
  plan: Awaited<ReturnType<typeof planDashboardStream>>,
  signal: AbortSignal,
): Promise<{ complete: boolean; widgets: WidgetResult[]; cacheKeys: Record<string, string> }> {
  const widgets = [...plan.widgets]
  const cacheKeys = { ...plan.cacheKeys }
  let hadError = false
  if (plan.pendingCount > 0) {
    await plan.stream((frame: DashboardStreamTailFrame) => {
      if (frame.type === 'widget') {
        widgets.push(frame.widget)
        if (frame.cacheKey !== null) cacheKeys[frame.widget.id] = frame.cacheKey
      } else if (frame.type === 'error') {
        hadError = true
      }
    }, signal)
  }
  return { complete: !signal.aborted && !hadError, widgets, cacheKeys }
}
