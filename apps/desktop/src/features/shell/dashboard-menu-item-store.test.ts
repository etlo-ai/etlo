import { expect, test } from 'bun:test'
import {
  createDashboardMenuItemStore,
  HOVER_PREFETCH_DELAY_MS,
} from '~/features/shell/dashboard-menu-item-store'

function fakeTimers() {
  const scheduled: { callback: () => void; ms: number; cancelled: boolean }[] = []
  return {
    scheduled,
    scheduleTimeout: (callback: () => void, ms: number) => {
      const entry = { callback, ms, cancelled: false }
      scheduled.push(entry)
      return () => {
        entry.cancelled = true
      }
    },
    fireAll: () => {
      for (const entry of scheduled) {
        if (!entry.cancelled) entry.callback()
      }
    },
  }
}

test('renaming edits the draft, trims on save, requests refocus on key end, and ignores duplicate end calls', () => {
  const item = createDashboardMenuItemStore()
  const renamed: string[] = []

  expect(item.getSnapshot()).toEqual({ kind: 'idle' })

  item.startRename('Sales')
  expect(item.getSnapshot()).toEqual({ kind: 'renaming', draft: 'Sales' })

  item.editDraft('  Pipeline  ')
  expect(item.getSnapshot()).toEqual({ kind: 'renaming', draft: '  Pipeline  ' })

  item.finishRename(true, 'key', 'Sales', (title) => renamed.push(title))
  item.finishRename(true, 'blur', 'Sales', (title) => renamed.push(title))

  expect(item.getSnapshot()).toEqual({ kind: 'idle' })
  expect(renamed).toEqual(['Pipeline'])
  expect(item.takeRefocus()).toBe(true)
  expect(item.takeRefocus()).toBe(false)
})

test('cancelling rename or saving a blank or unchanged title does not rename', () => {
  const item = createDashboardMenuItemStore()
  const renamed: string[] = []
  const record = (title: string) => renamed.push(title)

  item.startRename('Sales')
  item.editDraft('Other')
  item.finishRename(false, 'key', 'Sales', record)
  expect(renamed).toEqual([])
  expect(item.takeRefocus()).toBe(true)

  item.startRename('Sales')
  item.editDraft('   ')
  item.finishRename(true, 'blur', 'Sales', record)
  expect(renamed).toEqual([])
  expect(item.takeRefocus()).toBe(false)

  item.startRename('Sales')
  item.editDraft(' Sales ')
  item.finishRename(true, 'blur', 'Sales', record)
  expect(renamed).toEqual([])
  expect(item.takeRefocus()).toBe(false)
})

test('delete confirmation opens and closes without disturbing an active rename', () => {
  const item = createDashboardMenuItemStore()

  item.setDeleting(true)
  expect(item.getSnapshot()).toEqual({ kind: 'deleting' })

  item.setDeleting(false)
  expect(item.getSnapshot()).toEqual({ kind: 'idle' })

  item.startRename('Sales')
  item.setDeleting(false)
  expect(item.getSnapshot()).toEqual({ kind: 'renaming', draft: 'Sales' })
})

test('editing draft outside renaming is ignored', () => {
  const item = createDashboardMenuItemStore()
  item.editDraft('Ignored')
  expect(item.getSnapshot()).toEqual({ kind: 'idle' })
})

test('hover prefetch waits 150 ms and cancels when pointer leaves before the delay', () => {
  const timers = fakeTimers()
  const item = createDashboardMenuItemStore({ scheduleTimeout: timers.scheduleTimeout })
  let prefetches = 0

  item.scheduleHoverPrefetch(() => {
    prefetches += 1
  })
  expect(timers.scheduled).toHaveLength(1)
  expect(timers.scheduled[0]?.ms).toBe(HOVER_PREFETCH_DELAY_MS)
  expect(HOVER_PREFETCH_DELAY_MS).toBe(150)
  expect(prefetches).toBe(0)

  item.cancelHoverPrefetch()
  timers.fireAll()
  expect(prefetches).toBe(0)
})

test('hover prefetch fires once the 150 ms delay elapses and replaces any prior timer', () => {
  const timers = fakeTimers()
  const item = createDashboardMenuItemStore({ scheduleTimeout: timers.scheduleTimeout })
  const calls: string[] = []

  item.scheduleHoverPrefetch(() => calls.push('first'))
  item.scheduleHoverPrefetch(() => calls.push('second'))
  expect(timers.scheduled[0]?.cancelled).toBe(true)

  timers.fireAll()
  expect(calls).toEqual(['second'])
})

test('starting rename cancels any pending hover prefetch', () => {
  const timers = fakeTimers()
  const item = createDashboardMenuItemStore({ scheduleTimeout: timers.scheduleTimeout })
  let prefetches = 0

  item.scheduleHoverPrefetch(() => {
    prefetches += 1
  })
  item.startRename('Sales')
  timers.fireAll()
  expect(prefetches).toBe(0)
})
