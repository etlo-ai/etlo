import type { CDPSession, Page } from 'playwright-core'

interface LongTaskRecord {
  durationMs: number
  startMs: number
}

export interface NetworkRequestRecord {
  method: string
  path: string
  status: number
  bytes: number
  durationMs: number
}

interface DuplicateFetchSummary {
  key: string
  count: number
}

export interface BrowserMetricsSnapshot {
  jsHeapUsedMb: number
  jsHeapTotalMb: number
  domNodes: number
  layoutCount: number
  recalcStyleCount: number
  taskDurationMs: number
}

export interface FrameStats {
  frames: number
  durationMs: number
  avgFps: number
  worstFrameMs: number
  droppedOver33Ms: number
  droppedOver50Ms: number
}

export interface ScenarioTelemetry {
  name: string
  elapsedMs: number
  domNodes: number
  domMutations: number
  longTasksCount: number
  longTasksMaxMs: number
  longTasksTotalMs: number
  jsHeapUsedMb: number
  layoutDelta: number
  recalcStyleDelta: number
  networkCount: number
  networkBytes: number
  duplicateFetches: DuplicateFetchSummary[]
  networkPaths?: string[]
  frames?: FrameStats
  extra?: Record<string, unknown>
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

export const TELEMETRY_INIT_SCRIPT = `(() => {
  window.__etloStress = {
    longTasks: [],
    mutations: 0,
    rafRunning: false,
    rafDeltas: [],
    rafStart: 0,
  };
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const obs = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          window.__etloStress.longTasks.push({
            durationMs: Math.round(entry.duration * 100) / 100,
            startMs: Math.round(entry.startTime * 100) / 100,
          });
        }
      });
      obs.observe({ entryTypes: ['longtask'] });
    } catch {}
  }
  const attachMutationObserver = () => {
    const target = document.documentElement || document.body;
    if (!target) return;
    const mo = new MutationObserver((records) => {
      window.__etloStress.mutations += records.length;
    });
    mo.observe(target, { childList: true, subtree: true, attributes: true });
  };
  if (document.documentElement) attachMutationObserver();
  else document.addEventListener('DOMContentLoaded', attachMutationObserver, { once: true });
})();`

export class BrowserTelemetryHarness {
  private readonly requests: NetworkRequestRecord[] = []
  private readonly requestStarts = new WeakMap<object, number>()

  constructor(
    private readonly page: Page,
    private readonly cdp: CDPSession,
  ) {}

  async init(): Promise<void> {
    await this.cdp.send('Performance.enable')
    this.page.on('request', (req) => {
      this.requestStarts.set(req, performance.now())
    })
    this.page.on('response', (res) => {
      const url = res.url()
      if (!url.includes('/api/')) return
      const req = res.request()
      const started = this.requestStarts.get(req) ?? performance.now()
      const durationMs = round2(performance.now() - started)
      const parsed = new URL(url)
      const path = `${parsed.pathname}${parsed.search}`
      const contentLen = Number(res.headers()['content-length'] ?? '0')
      const record: NetworkRequestRecord = {
        method: req.method(),
        path,
        status: res.status(),
        bytes: Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0,
        durationMs,
      }
      this.requests.push(record)
      if (record.bytes === 0 && !path.includes('/events')) {
        void res
          .body()
          .then((buf) => {
            record.bytes = buf.byteLength
          })
          .catch(() => {})
      }
    })
  }

  async cdpMetrics(): Promise<BrowserMetricsSnapshot> {
    const { metrics } = await this.cdp.send('Performance.getMetrics')
    const byName = new Map(metrics.map((entry) => [entry.name, entry.value]))
    const toMb = (bytes: number) => round2(bytes / (1024 * 1024))
    return {
      jsHeapUsedMb: toMb(byName.get('JSHeapUsedSize') ?? 0),
      jsHeapTotalMb: toMb(byName.get('JSHeapTotalSize') ?? 0),
      domNodes: Math.round(byName.get('Nodes') ?? 0),
      layoutCount: Math.round(byName.get('LayoutCount') ?? 0),
      recalcStyleCount: Math.round(byName.get('RecalcStyleCount') ?? 0),
      taskDurationMs: round2((byName.get('TaskDuration') ?? 0) * 1000),
    }
  }

  async resetCounters(): Promise<BrowserMetricsSnapshot> {
    this.requests.length = 0
    await this.page.evaluate(`(() => {
      const store = window.__etloStress;
      if (!store) return;
      store.longTasks = [];
      store.mutations = 0;
    })()`)
    return this.cdpMetrics()
  }

  async startFrameSampler(): Promise<void> {
    await this.page.evaluate(`(() => {
      const store = window.__etloStress;
      if (!store) return;
      store.rafRunning = true;
      store.rafDeltas = [];
      store.rafStart = performance.now();
      let prev = store.rafStart;
      const tick = (now) => {
        if (!store.rafRunning) return;
        store.rafDeltas.push(now - prev);
        prev = now;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })()`)
  }

  async stopFrameSampler(): Promise<FrameStats> {
    return (await this.page.evaluate(`(() => {
      const store = window.__etloStress;
      if (!store) {
        return { frames: 0, durationMs: 0, avgFps: 0, worstFrameMs: 0, droppedOver33Ms: 0, droppedOver50Ms: 0 };
      }
      store.rafRunning = false;
      const durationMs = Math.max(1, performance.now() - store.rafStart);
      const deltas = store.rafDeltas;
      const worstFrameMs = deltas.reduce((max, value) => Math.max(max, value), 0);
      const droppedOver33Ms = deltas.filter((d) => d > 33.4).length;
      const droppedOver50Ms = deltas.filter((d) => d > 50).length;
      return {
        frames: deltas.length,
        durationMs: Math.round(durationMs * 100) / 100,
        avgFps: Math.round((deltas.length / (durationMs / 1000)) * 10) / 10,
        worstFrameMs: Math.round(worstFrameMs * 100) / 100,
        droppedOver33Ms,
        droppedOver50Ms,
      };
    })()`)) as FrameStats
  }

  async finishScenario(
    name: string,
    startedAt: number,
    before: BrowserMetricsSnapshot,
    frames?: FrameStats,
    extra?: Record<string, unknown>,
  ): Promise<ScenarioTelemetry> {
    const elapsedMs = round2(performance.now() - startedAt)
    const after = await this.cdpMetrics()
    const domStats = (await this.page.evaluate(`(() => {
      const store = window.__etloStress;
      return {
        domNodes: document.querySelectorAll('*').length,
        longTasks: store ? store.longTasks : [],
        mutations: store ? store.mutations : 0,
      };
    })()`)) as { domNodes: number; longTasks: LongTaskRecord[]; mutations: number }
    const counts = new Map<string, number>()
    for (const req of this.requests) {
      const key = `${req.method} ${req.path.split('?')[0] ?? req.path}`
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const duplicateFetches: DuplicateFetchSummary[] = [...counts.entries()]
      .filter(([, count]) => count > 1)
      .map(([key, count]) => ({ key, count }))
      .sort((a, b) => b.count - a.count)

    const longTasksTotalMs = round2(domStats.longTasks.reduce((sum, item) => sum + item.durationMs, 0))
    const longTasksMaxMs = round2(domStats.longTasks.reduce((max, item) => Math.max(max, item.durationMs), 0))
    const networkBytes = this.requests.reduce((sum, item) => sum + item.bytes, 0)

    return {
      name,
      elapsedMs,
      domNodes: domStats.domNodes,
      domMutations: domStats.mutations,
      longTasksCount: domStats.longTasks.length,
      longTasksMaxMs,
      longTasksTotalMs,
      jsHeapUsedMb: after.jsHeapUsedMb,
      layoutDelta: after.layoutCount - before.layoutCount,
      recalcStyleDelta: after.recalcStyleCount - before.recalcStyleCount,
      networkCount: this.requests.length,
      networkBytes,
      duplicateFetches,
      networkPaths: this.requests.map(
        (req) => `${req.method} ${req.path} (${req.status}, ${req.durationMs}ms)`,
      ),
      ...(frames ? { frames } : {}),
      ...(extra ? { extra } : {}),
    }
  }
}
