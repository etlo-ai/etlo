export class VirtualClock {
  private nowMs: number

  constructor(initialIso = '2026-03-01T12:00:00.000Z') {
    this.nowMs = Date.parse(initialIso)
  }

  readonly now = (): Date => new Date(this.nowMs)

  iso(): string {
    return new Date(this.nowMs).toISOString()
  }

  jumpMs(deltaMs: number): { from: string; to: string } {
    const from = this.iso()
    this.nowMs += deltaMs
    return { from, to: this.iso() }
  }
}
