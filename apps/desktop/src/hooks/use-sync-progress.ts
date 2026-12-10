import { useSelector } from '~/lib/effect-store'
import type { EngineEvent } from '~/lib/engine'
import { createStore } from '~/lib/store'

type SyncEvent = Extract<EngineEvent, { type: 'sync' }>

export interface LiveProgress {
  message: string
  stream?: string
  partition?: SyncEvent['partition']
  queued?: SyncEvent['queued']
}

const sameProgress = (a: LiveProgress | undefined, b: LiveProgress | null) =>
  a?.message === b?.message &&
  a?.stream === b?.stream &&
  a?.queued === b?.queued &&
  a?.partition?.number === b?.partition?.number &&
  a?.partition?.total === b?.partition?.total &&
  a?.partition?.kind === b?.partition?.kind

const syncProgressStore = createStore({} as Readonly<Record<string, LiveProgress>>, (read, publish) => ({
  set(sourceId: string, next: LiveProgress | null) {
    const current = read()
    if (sameProgress(current[sourceId], next)) return
    if (next === null) {
      const { [sourceId]: _, ...rest } = current
      publish(rest)
    } else {
      publish({ ...current, [sourceId]: next })
    }
  },
  clear() {
    if (Object.keys(read()).length === 0) return
    publish({})
  },
}))

export const liveProgressOf = (sourceId: string): LiveProgress | undefined =>
  syncProgressStore.getSnapshot()[sourceId]

export function setSyncProgress(sourceId: string, next: LiveProgress | null) {
  syncProgressStore.set(sourceId, next)
}

export function clearSyncProgress() {
  syncProgressStore.clear()
}

const identity = (all: Readonly<Record<string, LiveProgress>>) => all

export function useSyncProgress(): Readonly<Record<string, LiveProgress>>
export function useSyncProgress<T>(
  select: (progress: Readonly<Record<string, LiveProgress>>) => T,
  isEqual?: (before: T, after: T) => boolean,
): T
export function useSyncProgress(
  select?: (progress: Readonly<Record<string, LiveProgress>>) => unknown,
  isEqual?: (before: unknown, after: unknown) => boolean,
) {
  return useSelector(syncProgressStore, select ?? identity, isEqual)
}
