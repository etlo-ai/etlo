import type { EngineLimitsRequest, EngineLimitsState } from '~/lib/desktop'
import { createStore } from '~/lib/store'

export interface EngineLimitsDraft {
  memoryLimitMiB?: string
  threads?: string
  maxSyncs?: string
}

export function displayedLimitValue(draftValue: string | undefined, override: number | undefined): string {
  if (draftValue !== undefined) return draftValue
  return override === undefined ? '' : String(override)
}

function parseField(
  raw: string,
  min: number,
  max: number,
  label: string,
): { ok: true; value: number | null } | { ok: false; problem: string } {
  const trimmed = raw.trim()
  if (trimmed === '') return { ok: true, value: null }
  if (!/^\d+$/.test(trimmed)) return { ok: false, problem: `${label} must be a whole number.` }
  const parsed = Number(trimmed)
  if (parsed < min || parsed > max) {
    return { ok: false, problem: `${label} must be between ${min} and ${max}.` }
  }
  return { ok: true, value: parsed }
}

export function evaluateLimitsDraft(
  draft: EngineLimitsDraft,
  state: EngineLimitsState,
): { ok: true; request: EngineLimitsRequest; dirty: boolean } | { ok: false; problem: string } {
  const memRaw = displayedLimitValue(draft.memoryLimitMiB, state.overrides.memoryLimitMiB)
  const threadsRaw = displayedLimitValue(draft.threads, state.overrides.threads)
  const syncsRaw = displayedLimitValue(draft.maxSyncs, state.overrides.maxSyncs)

  const mem = parseField(memRaw, state.bounds.minMemoryMiB, state.bounds.maxMemoryMiB, 'Memory limit (MiB)')
  if (!mem.ok) return mem
  const threads = parseField(threadsRaw, state.bounds.minThreads, state.bounds.maxThreads, 'Threads')
  if (!threads.ok) return threads
  const syncs = parseField(syncsRaw, state.bounds.minMaxSyncs, state.bounds.maxMaxSyncs, 'Syncs at once')
  if (!syncs.ok) return syncs

  const currentMem = state.overrides.memoryLimitMiB ?? null
  const currentThreads = state.overrides.threads ?? null
  const currentSyncs = state.overrides.maxSyncs ?? null
  const dirty = mem.value !== currentMem || threads.value !== currentThreads || syncs.value !== currentSyncs

  return {
    ok: true,
    dirty,
    request: {
      memoryLimitMiB: mem.value,
      threads: threads.value,
      maxSyncs: syncs.value,
    },
  }
}

export function hasCustomLimits(state: EngineLimitsState): boolean {
  return (
    state.overrides.memoryLimitMiB !== undefined ||
    state.overrides.threads !== undefined ||
    state.overrides.maxSyncs !== undefined
  )
}

export function createEngineLimitsDraft() {
  return createStore({} as EngineLimitsDraft, (read, publish) => ({
    setMemory: (memoryLimitMiB: string) => publish({ ...read(), memoryLimitMiB }),
    setThreads: (threads: string) => publish({ ...read(), threads }),
    setMaxSyncs: (maxSyncs: string) => publish({ ...read(), maxSyncs }),
    reset: () => publish({}),
  }))
}
