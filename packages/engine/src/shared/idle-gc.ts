const DEFAULT_IDLE_GC_MS = 15_000

export interface IdleGcOptions {
  readonly isBusy: () => boolean
  readonly delayMs?: number
  readonly collect?: () => void
}

function defaultCollect() {
  if (typeof Bun !== 'undefined' && typeof Bun.gc === 'function') Bun.gc(true)
}

export class IdleGcScheduler {
  private readonly delayMs: number
  private readonly collect: () => void
  private timer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(private readonly options: IdleGcOptions) {
    this.delayMs = options.delayMs ?? DEFAULT_IDLE_GC_MS
    this.collect = options.collect ?? defaultCollect
  }

  schedule() {
    if (this.closed) return
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      if (this.closed || this.options.isBusy()) return
      this.collect()
    }, this.delayMs)
    this.timer.unref()
  }

  close() {
    this.closed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
