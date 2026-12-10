import { expect, test } from 'bun:test'
import {
  dashboardSwitchReducer,
  dashboardSwitchShown,
  type DashboardSwitchEvent,
  type DashboardSwitchState,
} from '~/features/dashboard/dashboard-switch-reducer'
import { reducerTester } from '~/lib/reducer-tester'

function startAt(id: string) {
  const initial: DashboardSwitchState = { kind: 'settled', shownId: id, skeletonImmediate: false }
  return reducerTester(dashboardSwitchReducer, initial)
}

test('switching to an already-cached dashboard lands on it immediately without waiting', () => {
  const run = startAt('sales')
  expect(dashboardSwitchShown(run.state(), 'catalog', true)).toEqual({
    shownId: 'catalog',
    switching: false,
    skeletonImmediate: false,
  })
  run.send({ type: 'dashboard-opened', id: 'catalog', fromId: 'sales', ready: true })
  expect(run.state()).toEqual({ kind: 'settled', shownId: 'catalog', skeletonImmediate: false })
  expect(run.effects()).toEqual([])
})

test('switching to an uncached dashboard holds the current one until target-ready arrives', () => {
  const run = startAt('sales').send({
    type: 'dashboard-opened',
    id: 'catalog',
    fromId: 'sales',
    ready: false,
  })
  expect(run.state()).toEqual({ kind: 'switching', shownId: 'sales', pendingId: 'catalog' })
  expect(run.effects().at(-1)).toEqual({ type: 'wait-for-target', id: 'catalog' })
  expect(dashboardSwitchShown(run.state(), 'catalog', false)).toEqual({
    shownId: 'sales',
    switching: true,
    skeletonImmediate: false,
  })

  run.send({ type: 'target-ready', id: 'catalog' })
  expect(run.state()).toEqual({ kind: 'settled', shownId: 'catalog', skeletonImmediate: false })
  expect(run.effects().at(-1)).toEqual({ type: 'cancel-wait' })
})

test('a slow switch hands off to the target with an immediate skeleton after the wait runs out', () => {
  const run = startAt('sales').send(
    { type: 'dashboard-opened', id: 'catalog', fromId: 'sales', ready: false },
    { type: 'wait-ran-out', id: 'catalog' },
  )
  expect(run.state()).toEqual({ kind: 'settled', shownId: 'catalog', skeletonImmediate: true })
  expect(dashboardSwitchShown(run.state(), 'catalog', false)).toEqual({
    shownId: 'catalog',
    switching: false,
    skeletonImmediate: true,
  })
})

test('rapid switches ignore stale completions and leaving dashboards cancels the pending wait', () => {
  const events: DashboardSwitchEvent[] = [
    { type: 'dashboard-opened', id: 'catalog', fromId: 'sales', ready: false },
    { type: 'dashboard-opened', id: 'revenue', fromId: 'catalog', ready: false },
    { type: 'target-ready', id: 'catalog' },
  ]
  const run = startAt('sales').send(...events)
  expect(run.state()).toEqual({ kind: 'switching', shownId: 'sales', pendingId: 'revenue' })

  run.send({ type: 'dashboard-left' })
  expect(run.state()).toEqual({ kind: 'idle' })
  expect(run.effects().at(-1)).toEqual({ type: 'cancel-wait' })
})

test('opening a dashboard from a non-dashboard view ignores stale settled state from overview-driven exits', () => {
  const run = reducerTester(dashboardSwitchReducer, {
    kind: 'settled',
    shownId: 'deleted-dashboard',
    skeletonImmediate: true,
  })
  run.send({ type: 'dashboard-opened', id: 'catalog', fromId: null, ready: false })
  expect(run.state()).toEqual({ kind: 'settled', shownId: 'catalog', skeletonImmediate: false })
  expect(run.effects()).toEqual([])

  run.send({ type: 'dashboard-opened', id: 'deleted-dashboard', fromId: null, ready: false })
  expect(run.state()).toEqual({ kind: 'settled', shownId: 'deleted-dashboard', skeletonImmediate: false })
})

test('dashboardSwitchShown only holds the outgoing dashboard for the pending target', () => {
  const switching: DashboardSwitchState = { kind: 'switching', shownId: 'sales', pendingId: 'catalog' }
  expect(dashboardSwitchShown(switching, 'revenue', false)).toEqual({
    shownId: 'revenue',
    switching: false,
    skeletonImmediate: false,
  })
})
