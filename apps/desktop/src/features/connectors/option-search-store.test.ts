import { expect, test } from 'bun:test'
import { createOptionSearch, filterOptions } from './option-search-store'

const options = [
  { value: 'acme/api', label: 'API Service' },
  { value: 'acme/web', label: 'Web App' },
]

test('filterOptions matches labels and values case-insensitively and marks novel trimmed input addable', () => {
  expect(filterOptions(options, '  api  ', true)).toEqual({
    typed: 'api',
    shown: [options[0]!],
    addable: true,
  })
  expect(filterOptions(options, 'acme/web', true)).toEqual({
    typed: 'acme/web',
    shown: [options[1]!],
    addable: false,
  })
  expect(filterOptions(options, '   ', true)).toEqual({
    typed: '',
    shown: options,
    addable: false,
  })
  expect(filterOptions(options, 'acme/new', false)).toEqual({
    typed: 'acme/new',
    shown: [],
    addable: false,
  })
})

test('createOptionSearch edits, clears, and adds trimmed values while skipping unchanged publishes', () => {
  const store = createOptionSearch()
  const seen: string[] = []
  store.subscribe(() => void seen.push(store.getSnapshot()))

  store.edit('')
  store.clear()
  expect(seen).toEqual([])

  store.edit('  acme/docs  ')
  expect(store.getSnapshot()).toBe('  acme/docs  ')

  const added: string[] = []
  store.addTyped((value) => void added.push(value))
  expect(added).toEqual(['acme/docs'])
  expect(store.getSnapshot()).toBe('')

  store.addTyped((value) => void added.push(value))
  expect(added).toEqual(['acme/docs'])
  expect(seen).toEqual(['  acme/docs  ', ''])
})

test('submit toggles the first matching option without clearing, or adds a novel value and clears', () => {
  const store = createOptionSearch()
  const toggled: string[] = []
  const added: string[] = []
  const actions = {
    onToggle: (value: string) => void toggled.push(value),
    onAdd: (value: string) => void added.push(value),
  }

  store.edit('web')
  store.submit(options, actions)
  expect(toggled).toEqual(['acme/web'])
  expect(added).toEqual([])
  expect(store.getSnapshot()).toBe('web')

  store.edit('  acme/ops  ')
  store.submit(options, actions)
  expect(toggled).toEqual(['acme/web'])
  expect(added).toEqual(['acme/ops'])
  expect(store.getSnapshot()).toBe('')

  store.edit('missing')
  store.submit(options, { onToggle: actions.onToggle })
  expect(toggled).toEqual(['acme/web'])
  expect(store.getSnapshot()).toBe('missing')
})
