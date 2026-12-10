import { expect, test } from 'bun:test'
import { createStore } from '~/lib/store'

test('a store publishes a changed state to its listeners and ignores an unchanged one', () => {
  const store = createStore('', (read, publish) => ({
    edit: (next: string) => publish(next),
    append: (suffix: string) => publish(read() + suffix),
  }))
  const seen: string[] = []
  const unsubscribe = store.subscribe(() => void seen.push(store.getSnapshot()))

  store.edit('')
  expect(seen).toEqual([])

  store.edit('hi')
  store.append('!')
  expect(store.getSnapshot()).toBe('hi!')
  expect(seen).toEqual(['hi', 'hi!'])

  unsubscribe()
  store.edit('after')
  expect(seen).toEqual(['hi', 'hi!'])
})

test('a store with a custom equality check skips notifying when the next snapshot matches', () => {
  const store = createStore(
    { open: false, text: '' },
    (_read, publish) => ({
      set: (open: boolean, text: string) => publish({ open, text }),
    }),
    (before, after) => before.open === after.open && before.text === after.text,
  )
  let notified = 0
  store.subscribe(() => {
    notified++
  })

  store.set(false, '')
  expect(notified).toBe(0)

  store.set(true, 'hello')
  store.set(true, 'hello')
  expect(notified).toBe(1)
  expect(store.getSnapshot()).toEqual({ open: true, text: 'hello' })
})
