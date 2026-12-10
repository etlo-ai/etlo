import { expect, test } from 'bun:test'
import {
  draftShown,
  filterDraftReducer,
  type FilterDraft,
  type FilterDraftEvent,
} from '~/features/dashboard/filters/filter-draft-reducer'

const entered = (text: string, committed: string): FilterDraftEvent<string> => ({
  type: 'draft-entered',
  entered: text,
  committed,
})
const shown = (committed: string): FilterDraftEvent<string> => ({ type: 'value-shown', committed })
const after = (events: FilterDraftEvent<string>[]) =>
  events.reduce<FilterDraft<string>>(filterDraftReducer, undefined)

test('what was typed shows in place of the filter value until it is committed', () => {
  expect(draftShown(after([entered('acme', '')]), '')).toBe('acme')
})

test('Escape pressed in a text or number filter leaves the filter value showing', () => {
  expect(draftShown(after([entered('acme', ''), { type: 'escape-pressed' }]), '')).toBeUndefined()
})

test('a draft committed leaves the filter value showing, also when the filter takes no such value', () => {
  expect(draftShown(after([entered('12x', ''), { type: 'committed' }]), '')).toBeUndefined()
})

test('the date popover opened again starts from the filter value, not the days picked before it closed', () => {
  const picked = { from: '2026-01-05', to: '' }
  const days: FilterDraftEvent<typeof picked>[] = [
    { type: 'draft-entered', entered: picked, committed: 'all_time' },
    { type: 'popover-opened' },
  ]
  expect(draftShown(days.reduce(filterDraftReducer<typeof picked>, undefined), 'all_time')).toBeUndefined()
})

test('a draft gives way in the render that shows another filter value, before the reducer hears of it', () => {
  expect(draftShown(after([entered('acme', '')]), 'globex')).toBeUndefined()
})

test('what the control shows before a value is heard is what it shows once the reducer has heard it', () => {
  for (const before of [after([]), after([entered('acme', '')])]) {
    for (const committed of ['', 'globex']) {
      expect(draftShown(before, committed)).toBe(
        draftShown(filterDraftReducer(before, shown(committed)), committed),
      )
    }
  }
})

test('a draft dropped by another value stays dropped when the value before comes back (the browser Back)', () => {
  expect(draftShown(after([entered('acme', ''), shown('globex'), shown('')]), '')).toBeUndefined()
})

test('the filter value it was entered over showing again keeps the draft', () => {
  expect(draftShown(after([entered('acme', ''), shown('')]), '')).toBe('acme')
})
