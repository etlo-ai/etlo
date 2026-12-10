export interface LatencySummary {
  count: number
  minMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  meanMs: number
}

export interface MemorySnapshot {
  rssMb: number
  heapUsedMb: number
  externalMb: number
  arrayBuffersMb: number
}

export interface BenchmarkMeasurement {
  name: string
  coldMs?: number
  warm?: LatencySummary
  latency?: LatencySummary
  payloadBytes?: number
  gzipBytes?: number
  estTokens?: number
  rows?: number
  cacheHits?: number
  cacheMisses?: number
  errors?: number
  notes?: string
  explainTop?: string[]
  memory?: MemorySnapshot
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function percentile(sorted: readonly number[], pct: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1))
  return round2(sorted[index] ?? 0)
}

export function summarizeLatencies(samples: readonly number[]): LatencySummary {
  if (samples.length === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, meanMs: 0 }
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, value) => acc + value, 0)
  return {
    count: sorted.length,
    minMs: round2(sorted[0] ?? 0),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: round2(sorted[sorted.length - 1] ?? 0),
    meanMs: round2(sum / sorted.length),
  }
}

function sampleMemory(): MemorySnapshot {
  const usage = process.memoryUsage()
  const toMb = (bytes: number) => round2(bytes / (1024 * 1024))
  return {
    rssMb: toMb(usage.rss),
    heapUsedMb: toMb(usage.heapUsed),
    externalMb: toMb(usage.external),
    arrayBuffersMb: toMb(usage.arrayBuffers),
  }
}

export class PeakMemoryTracker {
  private peakRssMb = 0
  private peakHeapMb = 0

  record(): MemorySnapshot {
    const snap = sampleMemory()
    if (snap.rssMb > this.peakRssMb) this.peakRssMb = snap.rssMb
    if (snap.heapUsedMb > this.peakHeapMb) this.peakHeapMb = snap.heapUsedMb
    return snap
  }

  summary(): { peakRssMb: number; peakHeapMb: number; current: MemorySnapshot } {
    return { peakRssMb: this.peakRssMb, peakHeapMb: this.peakHeapMb, current: this.record() }
  }
}

export async function measureOnce<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now()
  const value = await work()
  return { value, ms: round2(performance.now() - started) }
}

export async function measureRepeated<T>(
  iterations: number,
  work: (index: number) => Promise<T>,
): Promise<{ last: T | undefined; summary: LatencySummary }> {
  const samples: number[] = []
  let last: T | undefined
  for (let i = 0; i < iterations; i++) {
    const { value, ms } = await measureOnce(() => work(i))
    last = value
    samples.push(ms)
  }
  return { last, summary: summarizeLatencies(samples) }
}

export function payloadSizes(value: unknown): { bytes: number; gzipBytes: number; estTokens: number } {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const raw = Buffer.from(text, 'utf8')
  const compressed = Bun.gzipSync(raw)
  return {
    bytes: raw.byteLength,
    gzipBytes: compressed.byteLength,
    estTokens: Math.ceil(raw.byteLength / 4),
  }
}

export function extractExplainOperators(explainText: string, maxLines = 12): string[] {
  const interesting = explainText
    .split('\n')
    .map((line) => line.trimEnd())
    .filter(
      (line) =>
        /Total Time:|SEQ_SCAN|HASH_GROUP_BY|HASH_JOIN|IE_JOIN|PIECEWISE|NESTED_LOOP|TOP_N|WINDOW|FILTER|PROJECTION|CTE|MATERIALIZED/i.test(
          line,
        ) || /\d+\.\d+s/.test(line),
    )
  return interesting.slice(0, maxLines)
}
