import { expect, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { createDashboardSwitchStore, SKELETON_DELAY_MS } from '~/features/dashboard/dashboard-switch-store'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import type { DashboardData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const prefetched: { id: string; filterState: FilterState }[] = []
  const timers = new Map<number, { callback: () => void; ms: number }>()
  let nextId = 1

  const store = createDashboardSwitchStore({
    readFilterState: (id): FilterState => (id === 'catalog' ? { medium: 'paper' } : {}),
    prefetch: (_client, id, filterState) => {
      prefetched.push({ id, filterState })
    },
    scheduleTimeout: (callback, ms) => {
      const id = nextId++
      timers.set(id, { callback, ms })
      return () => void timers.delete(id)
    },
  })

  return {
    queryClient,
    store,
    prefetched,
    pendingMs: () => [...timers.values()].map((timer) => timer.ms),
    fireTimeout: () => {
      for (const [id, { callback }] of Array.from(timers.entries())) {
        timers.delete(id)
        callback()
      }
    },
  }
}

test('holds outgoing dashboard while prefetching target and settles once cached', () => {
  const env = setup()
  env.store.viewChanged('catalog', 'sales', env.queryClient)
  expect(env.store.getSnapshot()).toEqual({ kind: 'switching', shownId: 'sales', pendingId: 'catalog' })
  expect(env.prefetched).toEqual([{ id: 'catalog', filterState: { medium: 'paper' } }])
  expect(env.pendingMs()).toEqual([SKELETON_DELAY_MS])

  env.queryClient.setQueryData(queryKeys.dashboard.data('catalog', { medium: 'paper' }), {
    dashboard: { id: 'catalog', title: 'Catalog', filters: [], blocks: [] },
  } as unknown as DashboardData)

  expect(env.store.getSnapshot()).toEqual({
    kind: 'settled',
    shownId: 'catalog',
    skeletonImmediate: false,
  })
  expect(env.pendingMs()).toEqual([])
  env.store.dispose()
})

test('timeout settles with immediate skeleton and leaving dashboards cancels active waits', () => {
  const env = setup()
  env.store.viewChanged('catalog', 'sales', env.queryClient)
  env.fireTimeout()
  expect(env.store.getSnapshot()).toEqual({
    kind: 'settled',
    shownId: 'catalog',
    skeletonImmediate: true,
  })

  env.store.viewChanged('revenue', 'catalog', env.queryClient)
  expect(env.pendingMs()).toEqual([SKELETON_DELAY_MS])
  env.store.viewChanged(null, 'revenue', env.queryClient)
  expect(env.store.getSnapshot()).toEqual({ kind: 'idle' })
  expect(env.pendingMs()).toEqual([])
  env.store.dispose()
})

test('dispose cancels active waits and resets the store to idle', () => {
  const env = setup()
  env.store.viewChanged('catalog', 'sales', env.queryClient)
  expect(env.store.getSnapshot()).toEqual({ kind: 'switching', shownId: 'sales', pendingId: 'catalog' })
  expect(env.pendingMs()).toEqual([SKELETON_DELAY_MS])

  env.store.dispose()
  expect(env.store.getSnapshot()).toEqual({ kind: 'idle' })
  expect(env.pendingMs()).toEqual([])
})
