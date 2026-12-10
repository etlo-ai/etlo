export class PRNG {
  private state: number

  constructor(readonly seed: number) {
    this.state = seed >>> 0
  }

  next(): number {
    let t = (this.state += 0x6d2b79f5)
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }

  bool(probability = 0.5): boolean {
    return this.next() < probability
  }

  int(min: number, max: number): number {
    if (max <= min) return min
    return min + Math.floor(this.next() * (max - min + 1))
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('PRNG.pick called on empty array')
    const chosen = items[Math.floor(this.next() * items.length)]
    if (chosen === undefined) throw new Error('PRNG.pick index out of range')
    return chosen
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items]
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1))
      const a = copy[i]
      const b = copy[j]
      if (a !== undefined && b !== undefined) {
        copy[i] = b
        copy[j] = a
      }
    }
    return copy
  }
}

export interface TraceEntry {
  round: number
  step: string
  detail?: unknown
}

export class EventTranscript {
  readonly entries: TraceEntry[] = []

  record(round: number, step: string, detail?: unknown) {
    this.entries.push({ round, step, ...(detail !== undefined ? { detail } : {}) })
  }

  format(maxEntries = 120): string {
    const slice = this.entries.length > maxEntries ? this.entries.slice(-maxEntries) : this.entries
    const skipped = this.entries.length - slice.length
    const lines = skipped > 0 ? [`... (${skipped} earlier steps omitted)`] : []
    for (const entry of slice) {
      const detail = entry.detail === undefined ? '' : ` ${JSON.stringify(entry.detail)}`
      lines.push(`  [r${entry.round}] ${entry.step}${detail}`)
    }
    return lines.join('\n')
  }
}
