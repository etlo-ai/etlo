import { formatDuration } from '@etlo/connector-sdk'
import { systemClock, type Clock } from '../shared/clock.ts'
import type { StopReason } from './run-in-progress.ts'
import type { RunProgress } from './runner.ts'

export interface RunLimits {
  stallAfterMs: number
  checkEveryMs: number
  pauseAfterStalls: number
  progressEveryMs: number
  catchUpEveryMs: number
}

export const DEFAULT_MAX_SYNCS = 4

export function maxSyncsFromEnv(value: string | undefined) {
  if (value === undefined || value === '') return undefined
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(
      `ETLO_MAX_SYNCS is "${value}": set it to how many syncs may run at once, a whole number from 1 up, or unset it for the default of ${DEFAULT_MAX_SYNCS}`,
    )
  }
  return parsed
}

export const stallNote = (limits: Pick<RunLimits, 'stallAfterMs'>) =>
  `no progress for ${formatDuration(limits.stallAfterMs)}`

export const DEFAULT_RUN_LIMITS: RunLimits = {
  stallAfterMs: 10 * 60_000,
  checkEveryMs: 60_000,
  pauseAfterStalls: 3,
  progressEveryMs: 300,
  catchUpEveryMs: 5_000,
}

const REST_PER_COST = 20

export class Paced {
  private nextAt: number
  private running = false
  private waiting: (() => void) | null = null
  private wake: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly everyMs: number,
    private readonly nowMs: () => number = () => performance.now(),
  ) {
    this.nextAt = this.nowMs() + everyMs
  }

  get due() {
    return !this.running && this.nowMs() >= this.nextAt
  }

  async turn(task: () => Promise<void>) {
    this.running = true
    const started = this.nowMs()
    try {
      await task()
    } finally {
      const ended = this.nowMs()
      this.nextAt = ended + Math.max(this.everyMs, (ended - started) * REST_PER_COST)
      this.running = false
      if (this.waiting) this.wakeAtRestEnd()
    }
  }

  whenDue(start: () => void) {
    this.forgetWaiting()
    if (this.due) {
      start()
      return
    }
    this.waiting = start
    if (!this.running) this.wakeAtRestEnd()
  }

  stop() {
    this.forgetWaiting()
  }

  private forgetWaiting() {
    this.waiting = null
    clearTimeout(this.wake)
  }

  private wakeAtRestEnd() {
    clearTimeout(this.wake)
    this.wake = setTimeout(
      () => {
        const start = this.waiting
        if (start) this.whenDue(start)
      },
      Math.max(0, this.nextAt - this.nowMs()),
    )
  }
}

export class RunWatchdog {
  private lastProgressAt: number
  private waitingUntil = 0
  private lastKey = ''
  private readonly clock: Clock

  constructor(
    private readonly limits: RunLimits,
    startedAt?: number,
    clock: Clock = systemClock,
  ) {
    this.clock = clock
    this.lastProgressAt = startedAt ?? this.clock().getTime()
  }

  progress(progress: RunProgress, now = this.clock().getTime()) {
    const key = progressKey(progress)
    if (key === this.lastKey) return
    this.lastKey = key
    this.lastProgressAt = now
    this.waitingUntil = 0
  }

  waiting(until: number) {
    this.waitingUntil = Math.max(this.waitingUntil, until)
  }

  check(now = this.clock().getTime()): StopReason | null {
    const since = Math.max(this.lastProgressAt, this.waitingUntil)
    if (now - since < this.limits.stallAfterMs) return null
    this.lastProgressAt = now
    this.waitingUntil = 0
    return 'stalled'
  }
}

const progressKey = (p: RunProgress) =>
  `${p.stream ?? ''}|${p.streamsDone}|${p.records}|${p.pages}|${p.commits}`
