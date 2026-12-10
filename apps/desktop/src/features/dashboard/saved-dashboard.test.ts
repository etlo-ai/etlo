import { UTC } from '@etlo/calendar'
import { afterEach, expect, test } from 'bun:test'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { EngineError, type DashboardData } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import {
  applySavedDashboard,
  beginEdit,
  carryOutSaveErrorMove,
  editBase,
  saveErrorMove,
} from './saved-dashboard'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function view(id: string, head: string): DashboardData {
  return {
    dashboard: { id, title: id, blocks: [] },
    widgets: [],
    filterProblems: {},
    filterCapabilities: {},
    sources: [],
    blockedModels: [],
    tables: [],
    head,
    timezone: UTC,
  }
}

function setup(head: string) {
  const id = crypto.randomUUID()
  const engine = { head }
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())
  const key = queryKeys.dashboard.data(id, {})
  const fetchView = async () => view(id, engine.head)
  return { id, engine, queryClient, key, fetchView }
}

async function showView(
  queryClient: QueryClient,
  key: readonly unknown[],
  fetchView: () => Promise<DashboardData>,
) {
  const observer = new QueryObserver(queryClient, { queryKey: key, queryFn: fetchView })
  const unsubscribe = observer.subscribe(() => {})
  cleanups.push(unsubscribe)
  await queryClient.fetchQuery({ queryKey: key, queryFn: fetchView })
}

function save(queryClient: QueryClient, engine: { head: string }, id: string, head: string) {
  engine.head = head
  applySavedDashboard(queryClient, id, { dashboard: { id, title: id, blocks: [] }, commit: head, head })
}

async function projectChanged(queryClient: QueryClient) {
  await queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all })
  await queryClient.invalidateQueries({ queryKey: queryKeys.history.all })
}

test('the second save sends the head the first one answered, not the stale history list', async () => {
  const { id, engine, queryClient, key, fetchView } = setup('H1')
  await showView(queryClient, key, fetchView)
  // React Query: invalidateQueries refetches only active queries, those an observer watches.
  queryClient.setQueryData(queryKeys.history.list, [{ id: 'H1' }])

  beginEdit(queryClient, id)
  expect(editBase(queryClient, id)).toBe('H1')
  save(queryClient, engine, id, 'H2')
  await projectChanged(queryClient)

  beginEdit(queryClient, id)
  expect(editBase(queryClient, id)).toBe('H2')
})

test('right after a filter change, the newest cached view stands in for the one still loading', async () => {
  const { id, queryClient } = setup('H2')
  queryClient.setQueryData(queryKeys.dashboard.data(id, { owner: 'Ada' }), view(id, 'H1'), { updatedAt: 1 })
  queryClient.setQueryData(queryKeys.dashboard.data(id, { owner: 'Bob' }), view(id, 'H2'), { updatedAt: 2 })
  const pending = new QueryObserver(queryClient, {
    queryKey: queryKeys.dashboard.data(id, { owner: 'Cy' }),
    queryFn: () => new Promise<DashboardData>(() => {}),
  })
  cleanups.push(pending.subscribe(() => {}))

  beginEdit(queryClient, id)
  expect(editBase(queryClient, id)).toBe('H2')
})

test('an edit begun before the last save answered builds on that save', async () => {
  const { id, engine, queryClient, key, fetchView } = setup('H1')
  await showView(queryClient, key, fetchView)

  beginEdit(queryClient, id)
  const firstHead = editBase(queryClient, id)
  beginEdit(queryClient, id)
  save(queryClient, engine, id, 'H2')
  const secondHead = editBase(queryClient, id)

  expect(firstHead).toBe('H1')
  expect(secondHead).toBe('H2')
})

test('a change saved elsewhere after the edit began leaves the edit on its older head', async () => {
  const { id, engine, queryClient, key, fetchView } = setup('H1')
  await showView(queryClient, key, fetchView)

  beginEdit(queryClient, id)
  engine.head = 'H2'
  await projectChanged(queryClient)
  expect(queryClient.getQueryData<DashboardData>(key)?.head).toBe('H2')

  expect(editBase(queryClient, id)).toBe('H1')
})

test('an edit that ended without a save leaves nothing stale for the next one', async () => {
  const { id, engine, queryClient, key, fetchView } = setup('H1')
  await showView(queryClient, key, fetchView)

  beginEdit(queryClient, id)
  engine.head = 'H2'
  await projectChanged(queryClient)

  beginEdit(queryClient, id)
  expect(editBase(queryClient, id)).toBe('H2')
})

test('filter options keyed "widgets" are not mistaken for a view', () => {
  const { id, queryClient } = setup('H1')
  queryClient.setQueryData(queryKeys.dashboard.filterOptions(id), { widgets: ['a', 'b'] })
  expect(editBase(queryClient, id)).toBeUndefined()
})

test("the editor's draft results, which carry the head the draft started from, are not mistaken for a view", () => {
  const { id, queryClient } = setup('H2')
  queryClient.setQueryData(queryKeys.dashboard.data(id, {}), view(id, 'H2'), { updatedAt: 1 })
  queryClient.setQueryData(
    queryKeys.dashboard.draft.data(id, {}),
    { ...view(id, 'H1'), draft: true },
    { updatedAt: 2 },
  )
  expect(editBase(queryClient, id)).toBe('H2')
})

test('a save the engine refused as stale fetches the dashboard and its history again, reverts the editor, and says it was reloaded', () => {
  const move = saveErrorMove(new EngineError('head moved', 409), 'text')
  expect(move).toEqual({
    kind: 'reload',
    refetch: [queryKeys.dashboard.all, queryKeys.history.all],
    message: 'Someone else changed this dashboard; it has been reloaded',
  })
  const { queryClient } = setup('H1')
  let reverted = 0
  carryOutSaveErrorMove(queryClient, move, () => {
    reverted += 1
  })
  expect(reverted).toBe(1)
})

test('a save that failed for any other reason is reported as a failure to save it, and nothing is fetched', () => {
  for (const error of [
    new EngineError('no access', 403),
    new EngineError('boom', 500),
    new TypeError('offline'),
  ]) {
    expect(saveErrorMove(error, 'text')).toEqual({ kind: 'report', error, what: 'save the text' })
  }
})
