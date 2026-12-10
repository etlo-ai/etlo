import { expect, test } from 'bun:test'
import { startingView, viewToShow } from '~/hooks/workspace-view'

const sales = { id: 'sales' }
const churn = { id: 'churn' }

test('a fresh start opens the Agent page', () => {
  expect(startingView(null)).toEqual({ kind: 'chat' })
})

test('no view shows until the overview has loaded', () => {
  expect(viewToShow(startingView(null), undefined)).toBeUndefined()
  expect(viewToShow(startingView('sales'), undefined)).toBeUndefined()
})

test("the URL's dashboard opens after a reload", () => {
  const start = startingView('sales')
  expect(viewToShow(start, [churn, sales])).toEqual({ kind: 'dashboard', id: 'sales' })
})

test('an open dashboard that is deleted gives way to the Agent page', () => {
  const open = { kind: 'dashboard', id: 'sales' } as const
  expect(viewToShow(open, [churn])).toEqual({ kind: 'chat' })
})

test('a deleted dashboard that comes back before the user has moved shows again', () => {
  const open = { kind: 'dashboard', id: 'sales' } as const
  expect(viewToShow(open, [churn])).toEqual({ kind: 'chat' })
  expect(viewToShow(open, [churn, sales])).toEqual({ kind: 'dashboard', id: 'sales' })
})

test('a dashboard a stale URL names takes the view if it is made before the user has moved', () => {
  const start = startingView('sales')
  expect(viewToShow(start, [churn])).toEqual({ kind: 'chat' })
  expect(viewToShow(start, [churn, sales])).toEqual({ kind: 'dashboard', id: 'sales' })
})

test("a dashboard created later doesn't take the view", () => {
  const start = startingView(null)
  expect(viewToShow(start, [])).toEqual({ kind: 'chat' })
  expect(viewToShow(start, [sales])).toEqual({ kind: 'chat' })
})

test("a link to a widget opens that widget's explore view", () => {
  const start = startingView('sales', 'revenue')
  expect(start).toEqual({ kind: 'explore', dashboardId: 'sales', widgetId: 'revenue' })
  expect(viewToShow(start, [sales])).toEqual(start)
})

test('a widget in the URL without its dashboard opens the Agent page', () => {
  expect(startingView(null, 'revenue')).toEqual({ kind: 'chat' })
})

test('an explore view whose dashboard is deleted gives way to the Agent page', () => {
  expect(viewToShow(startingView('sales', 'revenue'), [churn])).toEqual({ kind: 'chat' })
})

test.each(['data', 'metrics', 'connectors', 'community', 'history', 'chat'] as const)(
  'the URL view=%s opens that workspace section directly',
  (kind) => {
    expect(startingView(null, null, kind)).toEqual({ kind })
  },
)

test('an unknown URL view falls back to the Agent page', () => {
  expect(startingView(null, null, 'not-a-view')).toEqual({ kind: 'chat' })
})

test('a table param opens that table view when no dashboard is named', () => {
  expect(startingView(null, null, null, 'demo.orders')).toEqual({ kind: 'table', table: 'demo.orders' })
})

test('dashboard takes precedence over view and table params', () => {
  expect(startingView('sales', null, 'data', 'demo.orders')).toEqual({ kind: 'dashboard', id: 'sales' })
})

test('a table URL that does not exist gives way to the Agent page', () => {
  const start = startingView(null, null, null, 'demo.missing')
  expect(viewToShow(start, [sales], (table) => table === 'demo.orders')).toEqual({ kind: 'chat' })
  expect(viewToShow(start, [sales], (table) => table === 'demo.missing')).toEqual(start)
})
