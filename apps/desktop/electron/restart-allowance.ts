export interface RestartAllowanceOptions {
  restarts: number
  withinMs: number
  nowMs: () => number
}

export class RestartAllowance {
  private takenAtMs: number[] = []

  constructor(private readonly options: RestartAllowanceOptions) {}

  get restarts() {
    return this.options.restarts
  }

  get withinMs() {
    return this.options.withinMs
  }

  take(): 'granted' | 'spent' {
    const nowMs = this.options.nowMs()
    this.takenAtMs = this.takenAtMs.filter((at) => nowMs - at < this.options.withinMs)
    if (this.takenAtMs.length >= this.options.restarts) return 'spent'
    this.takenAtMs.push(nowMs)
    return 'granted'
  }

  renew() {
    this.takenAtMs = []
  }
}
