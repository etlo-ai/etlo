import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { queryBlocks } from './layout.ts'
import type { WidgetResult } from './widgets.ts'

interface CachedDashboardDependencies {
  tables: string[]
  models: string[]
  sources: string[]
}

export interface CachedFrame0Snapshot {
  readonly snapshotKey: string
  readonly widgets: readonly WidgetResult[]
  readonly cacheKeys: Readonly<Record<string, string>>
  readonly dependencies: CachedDashboardDependencies
}

interface PrebuiltBufferEntry {
  readonly bytes: Uint8Array<ArrayBuffer>
}

const MAX_SNAPSHOTS = 32
const MAX_BUFFER_TOTAL_BYTES = 16 * 1024 * 1024
const MAX_SINGLE_BUFFER_BYTES = 4 * 1024 * 1024
const DONE_LINE = '{"type":"done"}\n'

const encoder = new TextEncoder()
const DASHBOARD_IDS = new WeakMap<DashboardDef, number>()
let nextDashboardObjId = 1

export function dashboardObjectId(dashboard: DashboardDef): number {
  let id = DASHBOARD_IDS.get(dashboard)
  if (id === undefined) {
    id = nextDashboardObjId++
    DASHBOARD_IDS.set(dashboard, id)
  }
  return id
}

export function hasHourlyWidget(dashboard: DashboardDef): boolean {
  return queryBlocks(dashboard).some((widget: WidgetDef) => widget.clock === 'hour')
}

export function canCacheFrame0(widgets: readonly WidgetResult[]): boolean {
  return widgets.every((widget) => widget.error === null)
}

export function applyKnownToSnapshot(
  snapshot: CachedFrame0Snapshot,
  known: Readonly<Record<string, string>>,
): {
  widgets: WidgetResult[]
  unchanged: string[]
  cacheKeys: Record<string, string>
} {
  const knownKeys = Object.keys(known)
  if (knownKeys.length === 0) {
    return {
      widgets: [...snapshot.widgets],
      unchanged: [],
      cacheKeys: { ...snapshot.cacheKeys },
    }
  }
  const widgets: WidgetResult[] = []
  const unchanged: string[] = []
  for (const widget of snapshot.widgets) {
    const key = snapshot.cacheKeys[widget.id]
    if (key !== undefined && known[widget.id] === key) {
      unchanged.push(widget.id)
    } else {
      widgets.push(widget)
    }
  }
  return {
    widgets,
    unchanged,
    cacheKeys: { ...snapshot.cacheKeys },
  }
}

export class DashboardStreamCache {
  private readonly snapshots = new Map<string, CachedFrame0Snapshot>()
  private readonly buffers = new Map<string, PrebuiltBufferEntry>()
  private bufferBytes = 0

  getSnapshot(key: string): CachedFrame0Snapshot | undefined {
    const found = this.snapshots.get(key)
    if (!found) return undefined
    this.snapshots.delete(key)
    this.snapshots.set(key, found)
    return found
  }

  setSnapshot(key: string, value: CachedFrame0Snapshot): void {
    this.snapshots.delete(key)
    if (this.snapshots.size >= MAX_SNAPSHOTS) {
      const oldest = this.snapshots.keys().next().value
      if (oldest !== undefined) this.snapshots.delete(oldest)
    }
    this.snapshots.set(key, value)
  }

  getBuffer(key: string): Uint8Array<ArrayBuffer> | undefined {
    const found = this.buffers.get(key)
    if (!found) return undefined
    this.buffers.delete(key)
    this.buffers.set(key, found)
    return found.bytes
  }

  encodeAndCacheBuffer(key: string, metaFrame: unknown): Uint8Array<ArrayBuffer> {
    const bytes = encoder.encode(`${JSON.stringify(metaFrame)}\n${DONE_LINE}`) as Uint8Array<ArrayBuffer>
    if (bytes.byteLength <= MAX_SINGLE_BUFFER_BYTES) {
      this.deleteBuffer(key)
      while (this.bufferBytes + bytes.byteLength > MAX_BUFFER_TOTAL_BYTES && this.buffers.size > 0) {
        const oldest = this.buffers.keys().next().value
        if (oldest === undefined) break
        this.deleteBuffer(oldest)
      }
      this.buffers.set(key, { bytes })
      this.bufferBytes += bytes.byteLength
    }
    return bytes
  }

  private deleteBuffer(key: string) {
    const existing = this.buffers.get(key)
    if (!existing) return
    this.buffers.delete(key)
    this.bufferBytes -= existing.bytes.byteLength
  }

  clear(): void {
    this.snapshots.clear()
    this.buffers.clear()
    this.bufferBytes = 0
  }
}
