import { storedStack, type DraftStack } from '~/features/dashboard-editor/draft/draft'
import { scheduleTimeout } from '~/lib/browser'
import type { DashboardDef } from '~/lib/engine'

export interface TimerScheduler {
  schedule: (callback: () => void, delayMs: number) => unknown
  cancel: (handle: unknown) => void
}

const defaultTimers: TimerScheduler = {
  schedule: (callback, delayMs) => scheduleTimeout(callback, delayMs),
  cancel: (handle) => (handle as () => void)(),
}

type WriteDraft = (definition: DashboardDef) => Promise<unknown>

export interface DraftSyncOptions {
  delayMs: number
  onError: (error: Error) => void
  timers?: TimerScheduler
}

export interface DraftSync {
  send: (definition: DashboardDef, write: WriteDraft) => void
  flush: (overrideWrite?: WriteDraft) => Promise<void>
  cancel: () => void
  dispose: () => void
}

export function createDraftSync({ delayMs, onError, timers = defaultTimers }: DraftSyncOptions): DraftSync {
  let queue: Promise<void> = Promise.resolve()
  let pending: { definition: DashboardDef; write: WriteDraft } | null = null
  let timer: unknown = undefined

  function clearTimer() {
    if (timer === undefined) return
    timers.cancel(timer)
    timer = undefined
  }

  function flush(overrideWrite?: WriteDraft): Promise<void> {
    clearTimer()
    const next = pending
    pending = null
    if (next) {
      const write = overrideWrite ?? next.write
      queue = queue
        .then(() => write(next.definition))
        .then(() => undefined)
        .catch((error: Error) => onError(error))
    }
    return queue
  }

  return {
    send: (definition, write) => {
      pending = { definition, write }
      clearTimer()
      timer = timers.schedule(() => void flush(), delayMs)
    },
    flush,
    cancel: () => {
      clearTimer()
      pending = null
    },
    dispose: clearTimer,
  }
}

export interface KeptStackWriterOptions {
  delayMs: number
  write: (value: string | null) => void
  timers?: TimerScheduler
}

export interface KeptStackWriter {
  schedule: (stack: DraftStack) => void
  clear: () => void
  cancel: () => void
}

export function createKeptStackWriter({
  delayMs,
  write,
  timers = defaultTimers,
}: KeptStackWriterOptions): KeptStackWriter {
  let timer: unknown = undefined

  function cancel() {
    if (timer === undefined) return
    timers.cancel(timer)
    timer = undefined
  }

  return {
    schedule: (stack) => {
      cancel()
      timer = timers.schedule(() => {
        timer = undefined
        write(storedStack(stack))
      }, delayMs)
    },
    clear: () => {
      cancel()
      write(null)
    },
    cancel,
  }
}
