import { autoGrain, MONDAY, parsePeriod, type Day, type Grain } from '@etlo/calendar'
import type { Revisions } from '../db/revisions.ts'
import type { MetricQueryInput } from '../shared/metrics.ts'
import { MODELS_SCHEMA } from '../shared/warehouse-names.ts'
import type { ProjectClock } from '../workspace/project-clock.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { MetricCatalog, MetricLifecycle } from './lifecycle.ts'
import type { MetricQueryRunner } from './query.ts'

const DEFAULT_CATALOG_PREWARM_DELAY_MS = 600
const DEFAULT_PREWARM_MIN_MODEL_ROWS = 100_000
const DEFAULT_CATALOG_PERIOD = 'last_90_days'
const MAX_WARMED_METRICS = 32

export interface MetricCatalogPrewarmerDeps {
  readonly revisions: Revisions
  readonly workspace: Workspace
  readonly projectClock: ProjectClock
  readonly metrics: MetricLifecycle
  readonly metricQuery: MetricQueryRunner
  readonly isBusy: () => boolean
  readonly delayMs?: number | null
  readonly minModelRows?: number
}

function defaultSparkGrain(period: string, today: Day): Grain {
  const parsed = parsePeriod(period)
  if (parsed.kind === 'problem') return 'month'
  return autoGrain(parsed, today, MONDAY)
}

function buildWarmInputs(catalog: MetricCatalog, today: Day): MetricQueryInput[] {
  const grain = defaultSparkGrain(DEFAULT_CATALOG_PERIOD, today)
  const inputs: MetricQueryInput[] = []
  for (const metric of catalog.metrics.slice(0, MAX_WARMED_METRICS)) {
    const time = catalog.time[metric.id]
    const hasTime = time !== undefined && time.kind !== 'timeless'
    if (!hasTime) {
      inputs.push({ metric: metric.id, period: 'all_time', grain: null })
      continue
    }
    inputs.push({ metric: metric.id, period: DEFAULT_CATALOG_PERIOD, grain: null, compare: 'previous' })
    inputs.push({ metric: metric.id, period: DEFAULT_CATALOG_PERIOD, grain })
    if (metric.target !== undefined) {
      inputs.push({ metric: metric.id, period: 'last_month', grain: null })
    }
  }
  return inputs
}

function hasLargeModel(rowCounts: ReadonlyMap<string, number>, minRows: number): boolean {
  const prefix = `${MODELS_SCHEMA}.`
  for (const [name, count] of rowCounts) {
    if (name.startsWith(prefix) && count >= minRows) return true
  }
  return false
}

export class MetricCatalogPrewarmer {
  private timer: ReturnType<typeof setTimeout> | null = null
  private abort: AbortController | null = null
  private running: Promise<void> | null = null
  private pendingReschedule = false
  private lastWarmedSignature: string | null = null
  private closing = false
  private readonly minModelRows: number
  private readonly delayMs: number | null

  constructor(private readonly deps: MetricCatalogPrewarmerDeps) {
    this.minModelRows = deps.minModelRows ?? DEFAULT_PREWARM_MIN_MODEL_ROWS
    this.delayMs = deps.delayMs === undefined ? DEFAULT_CATALOG_PREWARM_DELAY_MS : deps.delayMs
  }

  schedule(): void {
    if (this.closing || this.delayMs === null || this.deps.isBusy()) return
    if (this.running !== null) {
      this.pendingReschedule = true
      return
    }
    this.clearTimer()
    const timer = setTimeout(() => {
      if (this.timer === timer) this.timer = null
      this.launch()
    }, this.delayMs)
    timer.unref?.()
    this.timer = timer
  }

  cancel(): void {
    this.clearTimer()
    if (this.abort !== null) {
      this.abort.abort()
      this.abort = null
    }
  }

  async close(): Promise<void> {
    this.closing = true
    this.cancel()
    if (this.running !== null) await Promise.allSettled([this.running])
  }

  private clearTimer(): void {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
  }

  private stopped(signal: AbortSignal): boolean {
    return this.closing || this.deps.isBusy() || signal.aborted
  }

  private launch(): void {
    if (this.closing || this.deps.isBusy()) return
    if (this.running !== null) {
      this.pendingReschedule = true
      return
    }
    const controller = new AbortController()
    this.abort = controller
    const task = this.execute(controller.signal).finally(() => {
      if (this.abort === controller) this.abort = null
      if (this.running === task) this.running = null
      if (this.pendingReschedule && !this.closing) {
        this.pendingReschedule = false
        this.schedule()
      }
    })
    this.running = task
  }

  private async pendingSignature(signal: AbortSignal): Promise<{ signature: string; today: Day } | null> {
    if (this.stopped(signal)) return null
    const [{ rowCounts }, metricsStamp] = await Promise.all([
      this.deps.revisions.snapshot(),
      this.deps.workspace.metricsStamp(),
    ])
    if (this.stopped(signal) || !hasLargeModel(rowCounts, this.minModelRows)) return null
    const { today, timezone, weekStart } = this.deps.projectClock.moment()
    const signature = `${this.deps.revisions.version}\0${metricsStamp}\0${timezone}\0${today}\0${weekStart}`
    return signature === this.lastWarmedSignature ? null : { signature, today }
  }

  private async execute(signal: AbortSignal): Promise<void> {
    try {
      const pending = await this.pendingSignature(signal)
      if (!pending) return
      const catalog = await this.deps.metrics.catalog()
      if (this.stopped(signal) || catalog.metrics.length === 0) return
      const inputs = buildWarmInputs(catalog, pending.today)
      if (inputs.length === 0) return
      await this.deps.metricQuery.runBatch(inputs, signal)
      if (!signal.aborted && !this.closing) this.lastWarmedSignature = pending.signature
    } catch {
      return
    }
  }
}
