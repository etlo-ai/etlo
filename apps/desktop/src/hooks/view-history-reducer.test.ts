import { expect, test } from 'bun:test'
import {
  entryOnScreen,
  previousView,
  startOfHistory,
  viewHistoryReducer,
  type ViewHistoryEvent,
  type ViewRules,
} from '~/hooks/view-history-reducer'

function rulesWithout(...gone: string[]): ViewRules<string> {
  return {
    exists: (view) => !gone.includes(view),
    toShow: (view) => (gone.includes(view) ? 'agent' : view),
  }
}

const everything = rulesWithout()

const loading: ViewRules<string> = { exists: () => true, toShow: () => undefined }

function after(start: string, rules: ViewRules<string>, ...events: ViewHistoryEvent<string>[]) {
  return events.reduce((history, event) => viewHistoryReducer(history, event, rules), startOfHistory(start))
}

const picked = (view: string, scrollTop = 0): ViewHistoryEvent<string> => ({
  type: 'view-picked',
  view,
  scrollTop,
})
const back = (scrollTop = 0): ViewHistoryEvent<string> => ({ type: 'back-pressed', scrollTop })
const forward = (scrollTop = 0): ViewHistoryEvent<string> => ({ type: 'forward-pressed', scrollTop })

test('the starting view is on screen at the top, with nowhere to go back to', () => {
  const history = startOfHistory('agent')
  expect(entryOnScreen(history, everything.toShow)).toEqual({ view: 'agent', scrollTop: 0 })
  expect(previousView(history, everything.exists)).toBeUndefined()
})

test('nothing is on screen until the app can tell what to show', () => {
  expect(entryOnScreen(startOfHistory('sales'), loading.toShow)).toBeUndefined()
})

test('Back returns to the view a pick left, at the scroll position it was left at', () => {
  const history = after('sales', everything, picked('data', 300), back())
  expect(entryOnScreen(history, everything.toShow)).toEqual({ view: 'sales', scrollTop: 300 })
})

test('picking the view already on screen changes nothing', () => {
  const history = after('sales', everything, picked('sales', 300))
  expect(history).toEqual(startOfHistory('sales'))
})

test('Forward returns to the view Back left, and a new pick forgets it', () => {
  const wentBack = after('sales', everything, picked('data'), back(40))
  const returned = viewHistoryReducer(wentBack, forward(), everything)
  expect(entryOnScreen(returned, everything.toShow)).toEqual({ view: 'data', scrollTop: 40 })

  const pickedAnother = viewHistoryReducer(wentBack, picked('history'), everything)
  const stayed = viewHistoryReducer(pickedAnother, forward(), everything)
  expect(entryOnScreen(stayed, everything.toShow)?.view).toBe('history')
})

test('Back skips a view that no longer exists, and names the one it will return to', () => {
  const withoutChurn = rulesWithout('churn')
  const visited = after('sales', everything, picked('churn'), picked('data'))
  expect(previousView(visited, withoutChurn.exists)).toBe('sales')
  const history = viewHistoryReducer(visited, back(), withoutChurn)
  expect(entryOnScreen(history, withoutChurn.toShow)?.view).toBe('sales')
})

test('Forward skips a view that no longer exists', () => {
  const wentBack = after('sales', everything, picked('churn'), picked('data'), back(), back())
  const history = viewHistoryReducer(wentBack, forward(), rulesWithout('churn'))
  expect(entryOnScreen(history, everything.toShow)?.view).toBe('data')
})

test('a view Back skipped is forgotten, even if it exists again', () => {
  const visited = after('sales', everything, picked('churn'), picked('data'))
  const history = viewHistoryReducer(visited, back(), rulesWithout('churn'))
  expect(entryOnScreen(history, everything.toShow)?.view).toBe('sales')
  expect(previousView(history, everything.exists)).toBeUndefined()
})

test('the Agent page stands in at the top for an open dashboard that is deleted', () => {
  const history = after('data', everything, picked('sales', 0), back(120), forward())
  const sales = entryOnScreen(history, everything.toShow)
  expect(sales).toEqual({ view: 'sales', scrollTop: 120 })
  expect(sales).toBe(history.current)
  expect(entryOnScreen(history, rulesWithout('sales').toShow)).toEqual({ view: 'agent', scrollTop: 0 })
})

test('Back never returns to a dashboard that gave way: a move leaves from the Agent page that stood in', () => {
  const withoutSales = rulesWithout('sales')
  const history = after('sales', withoutSales, picked('data'), back())
  expect(entryOnScreen(history, withoutSales.toShow)?.view).toBe('agent')
  expect(previousView(history, withoutSales.exists)).toBeUndefined()
})

test('a dashboard that comes back after the user has moved does not take the view', () => {
  const history = after('sales', rulesWithout('sales'), picked('data'), back())
  expect(entryOnScreen(history, everything.toShow)?.view).toBe('agent')
})

test('picking the Agent page while it stands in keeps it once the dashboard comes back', () => {
  const history = after('sales', rulesWithout('sales'), picked('agent'))
  expect(entryOnScreen(history, everything.toShow)?.view).toBe('agent')
  expect(previousView(history, everything.exists)).toBeUndefined()
})

test('Back and Forward with nowhere to go change nothing, also while the Agent page stands in', () => {
  const history = startOfHistory('sales')
  const withoutSales = rulesWithout('sales')
  expect(viewHistoryReducer(history, back(), withoutSales)).toBe(history)
  expect(viewHistoryReducer(history, forward(), withoutSales)).toBe(history)
})

test('a pick made before the app can tell what to show keeps the starting view for Back', () => {
  const history = after('sales', loading, picked('agent'))
  expect(entryOnScreen(history, everything.toShow)?.view).toBe('agent')
  expect(previousView(history, everything.exists)).toBe('sales')
})

test('Back remembers the last 50 views', () => {
  const picks = Array.from({ length: 60 }, (_, n) => picked(`table-${n}`))
  const history = after('agent', everything, ...picks)
  expect(history.back).toHaveLength(50)
  expect(history.back[0]?.view).toBe('table-9')
})
