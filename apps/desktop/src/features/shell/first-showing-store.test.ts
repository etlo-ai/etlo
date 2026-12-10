import { expect, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import {
  AGENT_WAIT_MS,
  DASHBOARD_WAIT_MS,
  ENTRANCE_MS,
  NO_INITIAL_DASHBOARD,
  createFirstShowingStore,
  readinessFromQueryClient,
  type InitialDashboard,
} from '~/features/shell/first-showing-store'
import type { AgentSettings, AgentSetup, DashboardData, EngineInfo, Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { createStore } from '~/lib/store'

function fakeEnvironment(initialDashboard: InitialDashboard = NO_INITIAL_DASHBOARD) {
  const bootGone = createStore(false, (_read, publish) => ({ set: publish }))
  const timers = new Map<number, { callback: () => void; ms: number }>()
  const prefetched: { id: string; filterState: Record<string, unknown> }[] = []
  let nextId = 1

  const store = createFirstShowingStore({
    bootGone,
    scheduleTimeout: (callback, ms) => {
      const id = nextId++
      timers.set(id, { callback, ms })
      return () => void timers.delete(id)
    },
    prefetch: (_queryClient, id, filterState) => {
      prefetched.push({ id, filterState })
    },
    readInitialDashboard: () => initialDashboard,
  })

  function fireTimers(ms: number) {
    const matching = [...timers.entries()].filter(([, timer]) => timer.ms === ms)
    for (const [id, { callback }] of matching) {
      timers.delete(id)
      callback()
    }
  }

  return {
    bootGone,
    store,
    prefetched,
    get pendingTimers() {
      return [...timers.values()].map((timer) => timer.ms)
    },
    fireTimers,
  }
}

const OVERVIEW = { workspace: '/tmp/ws', dashboards: [], sources: [], models: [] } as unknown as Overview
const ENGINE = { url: 'http://127.0.0.1:4317', token: 't' } as unknown as EngineInfo
const API_KEY_READY = { runsOn: 'apiKey', hasApiKey: true } as unknown as AgentSettings
const API_KEY_MISSING = { runsOn: 'apiKey', hasApiKey: false } as unknown as AgentSettings
const CLAUDE_SETTINGS = { runsOn: 'claude', hasApiKey: false } as unknown as AgentSettings
const CLAUDE_SIGNED_IN = {
  signIns: [{ id: 'claude', state: 'signed_in', email: 'a@b.com', plan: 'pro' }],
} as unknown as AgentSetup
const CLAUDE_SIGNED_OUT = {
  signIns: [{ id: 'claude', state: 'signed_out' }],
} as unknown as AgentSetup

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } })
}

test('readinessFromQueryClient mirrors overview and agent panel settlement rules', async () => {
  const queryClient = makeClient()
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: false,
    agentReady: false,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.overview, OVERVIEW)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: false,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.settings, API_KEY_MISSING)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: true,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.settings, API_KEY_READY)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: false,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.engine, ENGINE)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: true,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.settings, CLAUDE_SETTINGS)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: false,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.agentSetup, CLAUDE_SIGNED_IN)
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: true,
    dashboardReady: true,
  })

  queryClient.setQueryData(queryKeys.agentSetup, CLAUDE_SIGNED_OUT)
  queryClient.removeQueries({ queryKey: queryKeys.engine })
  expect(readinessFromQueryClient(queryClient)).toEqual({
    workspaceReady: true,
    agentReady: true,
    dashboardReady: true,
  })

  const erroredClient = makeClient()
  erroredClient.setQueryData(queryKeys.overview, OVERVIEW)
  await erroredClient
    .fetchQuery({ queryKey: queryKeys.engine, queryFn: () => Promise.reject(new Error('offline')) })
    .catch(() => {})
  expect(readinessFromQueryClient(erroredClient)).toEqual({
    workspaceReady: true,
    agentReady: true,
    dashboardReady: true,
  })
})

test('initial dashboard prefetches on boot, holds loading briefly until ready, and times out at DASHBOARD_WAIT_MS', () => {
  const initial: InitialDashboard = { kind: 'dashboard', id: 'catalog', filterState: { medium: 'paper' } }
  const env = fakeEnvironment(initial)
  const queryClient = makeClient()
  const overviewWithCatalog = {
    ...OVERVIEW,
    dashboards: [{ id: 'catalog', title: 'Catalog', sources: [], problem: null }],
  } as unknown as Overview

  const stop = env.store.watchQueryClient(queryClient)
  expect(env.prefetched).toEqual([{ id: 'catalog', filterState: { medium: 'paper' } }])
  expect(env.store.getSnapshot()).toBe('loading')

  queryClient.setQueryData(queryKeys.overview, overviewWithCatalog)
  queryClient.setQueryData(queryKeys.settings, API_KEY_MISSING)
  expect(env.store.getSnapshot()).toBe('loading')
  expect(env.pendingTimers).toEqual([DASHBOARD_WAIT_MS])

  queryClient.setQueryData(queryKeys.dashboard.data('catalog', { medium: 'paper' }), {
    dashboard: { id: 'catalog', title: 'Catalog', filters: [], blocks: [] },
  } as unknown as DashboardData)
  expect(env.store.getSnapshot()).toBe('shown')
  expect(env.pendingTimers).toEqual([])
  stop()

  const slowEnv = fakeEnvironment(initial)
  const slowClient = makeClient()
  const stopSlow = slowEnv.store.watchQueryClient(slowClient)
  slowClient.setQueryData(queryKeys.overview, overviewWithCatalog)
  slowClient.setQueryData(queryKeys.settings, API_KEY_MISSING)
  expect(slowEnv.pendingTimers).toEqual([DASHBOARD_WAIT_MS])
  slowEnv.fireTimers(DASHBOARD_WAIT_MS)
  expect(slowEnv.store.getSnapshot()).toBe('shown')
  stopSlow()
})

test('boot does not wait on an initial dashboard id missing from overview', () => {
  const initial: InitialDashboard = { kind: 'dashboard', id: 'deleted', filterState: {} }
  const env = fakeEnvironment(initial)
  const queryClient = makeClient()
  const stop = env.store.watchQueryClient(queryClient)

  queryClient.setQueryData(queryKeys.overview, OVERVIEW)
  queryClient.setQueryData(queryKeys.settings, API_KEY_MISSING)
  expect(env.store.getSnapshot()).toBe('shown')
  expect(env.pendingTimers).toEqual([])
  stop()
})

test('query cache updates drive loading -> shown -> entered across boot dismissal', () => {
  const env = fakeEnvironment()
  const queryClient = makeClient()
  const stop = env.store.watchQueryClient(queryClient)

  expect(env.store.getSnapshot()).toBe('loading')
  expect(env.pendingTimers).toEqual([])

  queryClient.setQueryData(queryKeys.overview, OVERVIEW)
  expect(env.store.getSnapshot()).toBe('loading')
  expect(env.pendingTimers).toEqual([AGENT_WAIT_MS])

  queryClient.setQueryData(queryKeys.settings, API_KEY_READY)
  expect(env.pendingTimers).toEqual([AGENT_WAIT_MS])

  queryClient.setQueryData(queryKeys.engine, ENGINE)
  expect(env.store.getSnapshot()).toBe('shown')
  expect(env.pendingTimers).toEqual([])

  env.bootGone.set(true)
  expect(env.pendingTimers).toEqual([ENTRANCE_MS])

  env.fireTimers(ENTRANCE_MS)
  expect(env.store.getSnapshot()).toBe('entered')
  expect(env.pendingTimers).toEqual([])

  stop()
})

test('agent wait timeout finishes the first load and entrance cancels if boot screen returns', () => {
  const env = fakeEnvironment()
  const queryClient = makeClient()
  const stop = env.store.watchQueryClient(queryClient)

  queryClient.setQueryData(queryKeys.overview, OVERVIEW)
  expect(env.pendingTimers).toEqual([AGENT_WAIT_MS])

  env.fireTimers(AGENT_WAIT_MS)
  expect(env.store.getSnapshot()).toBe('shown')

  env.bootGone.set(true)
  expect(env.pendingTimers).toEqual([ENTRANCE_MS])

  env.bootGone.set(false)
  expect(env.pendingTimers).toEqual([])

  env.bootGone.set(true)
  expect(env.pendingTimers).toEqual([ENTRANCE_MS])

  env.fireTimers(ENTRANCE_MS)
  expect(env.store.getSnapshot()).toBe('entered')

  stop()
})

test('stopping the last watcher cancels pending timers while preserving completed boot state across remounts', () => {
  const env = fakeEnvironment()
  const queryClient = makeClient()

  const stopFirst = env.store.watchQueryClient(queryClient)
  queryClient.setQueryData(queryKeys.overview, OVERVIEW)
  expect(env.pendingTimers).toEqual([AGENT_WAIT_MS])

  stopFirst()
  expect(env.pendingTimers).toEqual([])
  expect(env.store.getSnapshot()).toBe('loading')

  const stopSecond = env.store.watchQueryClient(queryClient)
  expect(env.pendingTimers).toEqual([AGENT_WAIT_MS])

  queryClient.setQueryData(queryKeys.settings, API_KEY_MISSING)
  expect(env.store.getSnapshot()).toBe('shown')

  env.bootGone.set(true)
  env.fireTimers(ENTRANCE_MS)
  expect(env.store.getSnapshot()).toBe('entered')

  stopSecond()

  const freshClient = makeClient()
  const stopThird = env.store.watchQueryClient(freshClient)
  expect(env.store.getSnapshot()).toBe('entered')
  expect(env.pendingTimers).toEqual([])
  stopThird()
})
