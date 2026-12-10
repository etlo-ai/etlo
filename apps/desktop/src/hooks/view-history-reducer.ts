const LIMIT = 50

export interface ViewEntry<T> {
  view: T
  scrollTop: number
}

export interface ViewHistory<T> {
  current: ViewEntry<T>
  back: ViewEntry<T>[]
  forward: ViewEntry<T>[]
}

export interface ViewRules<T> {
  exists: (view: T) => boolean
  toShow: (view: T) => T | undefined
}

export type ViewHistoryEvent<T> =
  | { type: 'view-picked'; view: T; scrollTop: number }
  | { type: 'back-pressed'; scrollTop: number }
  | { type: 'forward-pressed'; scrollTop: number }

export function startOfHistory<T>(view: T): ViewHistory<T> {
  return { current: { view, scrollTop: 0 }, back: [], forward: [] }
}

export function entryOnScreen<T>(
  history: ViewHistory<T>,
  toShow: ViewRules<T>['toShow'],
): ViewEntry<T> | undefined {
  const view = toShow(history.current.view)
  if (view === undefined) return undefined
  return same(view, history.current.view) ? history.current : { view, scrollTop: 0 }
}

export function previousView<T>(history: ViewHistory<T>, exists: ViewRules<T>['exists']): T | undefined {
  return history.back[nearest(history.back, exists)]?.view
}

export function viewHistoryReducer<T>(
  history: ViewHistory<T>,
  event: ViewHistoryEvent<T>,
  { exists, toShow }: ViewRules<T>,
): ViewHistory<T> {
  const onScreen = entryOnScreen(history, toShow) ?? history.current
  const from = onScreen === history.current ? history : { ...history, current: onScreen }
  switch (event.type) {
    case 'view-picked':
      return pushed(from, event.view, event.scrollTop)
    case 'back-pressed':
      return stepped(from, 'back', event.scrollTop, exists) ?? history
    case 'forward-pressed':
      return stepped(from, 'forward', event.scrollTop, exists) ?? history
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

const nearest = <T>(entries: ViewEntry<T>[], exists: (view: T) => boolean) =>
  entries.findLastIndex((entry) => exists(entry.view))

function pushed<T>(history: ViewHistory<T>, next: T, scrollTop: number): ViewHistory<T> {
  const showing = history.current
  if (same(showing.view, next)) return history
  const back = [...history.back, { view: showing.view, scrollTop }].slice(-LIMIT)
  return { current: { view: next, scrollTop: 0 }, back, forward: [] }
}

function stepped<T>(
  history: ViewHistory<T>,
  direction: 'back' | 'forward',
  scrollTop: number,
  exists: (view: T) => boolean,
): ViewHistory<T> | undefined {
  const entries = direction === 'back' ? history.back : history.forward
  const index = nearest(entries, exists)
  const target = entries[index]
  if (!target) return undefined
  const left = { view: history.current.view, scrollTop }
  const remaining = entries.slice(0, index)
  if (direction === 'back') return { current: target, back: remaining, forward: [...history.forward, left] }
  return { current: target, back: [...history.back, left].slice(-LIMIT), forward: remaining }
}
