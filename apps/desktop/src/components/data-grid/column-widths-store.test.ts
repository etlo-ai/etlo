import { expect, test } from 'bun:test'
import type { GridColumn } from '~/components/data-grid/column-header'
import { columnsSignature, EMPTY_WIDTHS } from '~/components/data-grid/column-widths-reducer'
import {
  createColumnWidthsStore,
  createScrollerWidthStore,
  resizedWidthsFor,
} from '~/components/data-grid/column-widths-store'

const ORDERS = columnsSignature([
  { name: 'id', type: 'BIGINT', kind: 'number' },
  { name: 'customer', type: 'VARCHAR', kind: 'string' },
] satisfies GridColumn[])

const CUSTOMERS = columnsSignature([{ name: 'name', type: 'VARCHAR', kind: 'string' }] satisfies GridColumn[])

test('caches the initial fit lazily on the first non-empty page and reuses it across pages', () => {
  const store = createColumnWidthsStore()
  let measurements = 0

  expect(
    store.fitFor(ORDERS, false, () => {
      measurements += 1
      return { id: 60, customer: 180 }
    }),
  ).toBeUndefined()
  expect(measurements).toBe(0)

  const first = store.fitFor(ORDERS, true, () => {
    measurements += 1
    return { id: 60, customer: 180 }
  })
  expect(first).toEqual({ id: 60, customer: 180 })
  expect(measurements).toBe(1)

  const second = store.fitFor(ORDERS, true, () => {
    measurements += 1
    return { id: 99, customer: 340 }
  })
  expect(second).toBe(first)
  expect(measurements).toBe(1)
})

test('preserves fitted and resized widths per signature across tab switches', () => {
  const store = createColumnWidthsStore()

  store.fitFor(ORDERS, true, () => ({ id: 60, customer: 180 }))
  store.reportSizing(ORDERS, ['id', 'customer'], (old) => ({ ...old, customer: 420 }))

  store.fitFor(CUSTOMERS, true, () => ({ name: 150 }))
  store.reportSizing(CUSTOMERS, ['name'], (old) => ({ ...old, name: 280 }))

  expect(resizedWidthsFor(store.getSnapshot(), ORDERS)).toEqual({ customer: 420 })
  expect(resizedWidthsFor(store.getSnapshot(), CUSTOMERS)).toEqual({ name: 280 })
  expect(store.fitFor(ORDERS, true, () => ({ id: 1, customer: 1 }))).toEqual({ id: 60, customer: 180 })
  expect(store.fitFor(CUSTOMERS, true, () => ({ name: 1 }))).toEqual({ name: 150 })
})

test('resetting a column width removes it and returns EMPTY_WIDTHS when none remain', () => {
  const store = createColumnWidthsStore()
  let notifications = 0
  store.subscribe(() => {
    notifications += 1
  })

  store.reportSizing(ORDERS, ['id', 'customer'], (old) => ({ ...old, customer: 420 }))
  expect(notifications).toBe(1)
  expect(resizedWidthsFor(store.getSnapshot(), ORDERS)).toEqual({ customer: 420 })

  store.reportSizing(ORDERS, ['id', 'customer'], (old) =>
    Object.fromEntries(Object.entries(old).filter(([name]) => name !== 'customer')),
  )
  expect(notifications).toBe(2)
  expect(resizedWidthsFor(store.getSnapshot(), ORDERS)).toBe(EMPTY_WIDTHS)
})

test('handles sequential TanStack updates within one batch against live store state', () => {
  const store = createColumnWidthsStore()

  store.reportSizing(ORDERS, ['id', 'customer'], (old) => ({ ...old, customer: 220 }))
  store.reportSizing(ORDERS, ['id', 'customer'], (old) =>
    Object.fromEntries(Object.entries(old).filter(([name]) => name !== 'customer')),
  )

  expect(resizedWidthsFor(store.getSnapshot(), ORDERS)).toEqual({})
})

test('scroller width store measures parent width on attach, updates on resize, and disconnects on cleanup', () => {
  let onResize: (() => void) | undefined
  let disconnects = 0
  const store = createScrollerWidthStore((_node, measure) => {
    measure()
    onResize = measure
    return () => {
      disconnects += 1
    }
  })

  expect(store.getSnapshot()).toBe(0)
  expect(store.attach(null)).toBeUndefined()
  expect(store.attach({ parentElement: null })).toBeUndefined()

  const scroller = { clientWidth: 640 } as Element & { clientWidth: number }
  const stop = store.attach({ parentElement: scroller })
  expect(store.getSnapshot()).toBe(640)

  scroller.clientWidth = 960
  onResize?.()
  expect(store.getSnapshot()).toBe(960)

  stop?.()
  expect(disconnects).toBe(1)
})
