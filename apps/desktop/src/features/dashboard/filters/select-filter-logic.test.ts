import { describe, expect, test } from 'bun:test'
import {
  applyPastedOptions,
  filterSelectOptions,
  MAX_SELECT_VALUES,
  parsePastedList,
  selectAllMatching,
  selectOptionKey,
  unselectedMatchCount,
  type SelectOption,
} from '~/features/dashboard/filters/select-filter-logic'

const OPTIONS: SelectOption[] = [
  { value: 'us', label: 'United States' },
  { value: 'uk', label: 'United Kingdom' },
  { value: 'de', label: 'Germany' },
  { value: 'fr', label: 'France' },
]

describe('filterSelectOptions', () => {
  test('floats initially selected options above remaining options in multi-select mode', () => {
    const result = filterSelectOptions(OPTIONS, '', { multiple: true, pinned: ['fr', 'uk'] })
    expect(result.pinned.map((option) => option.value)).toEqual(['uk', 'fr'])
    expect(result.rest.map((option) => option.value)).toEqual(['us', 'de'])
    expect(result.all.map((option) => option.value)).toEqual(['uk', 'fr', 'us', 'de'])
  })

  test('preserves search filtering across both pinned and remaining options', () => {
    const result = filterSelectOptions(OPTIONS, 'united', { multiple: true, pinned: ['uk', 'fr'] })
    expect(result.pinned.map((option) => option.value)).toEqual(['uk'])
    expect(result.rest.map((option) => option.value)).toEqual(['us'])
  })

  test('keeps original order in single-select mode', () => {
    const result = filterSelectOptions(OPTIONS, '', { multiple: false, pinned: ['fr'] })
    expect(result.pinned).toEqual([])
    expect(result.rest.map((option) => option.value)).toEqual(['us', 'uk', 'de', 'fr'])
  })

  test('pins selected values outside available options at the top when options are ready', () => {
    const multi = filterSelectOptions(OPTIONS, '', {
      multiple: true,
      pinned: ['fr'],
      selected: ['jp', 'fr', null],
      optionsReady: true,
    })
    expect(multi.pinned).toEqual([
      { value: 'jp', label: 'jp', outsideFilter: true },
      { value: null, label: '(none)', outsideFilter: true },
      { value: 'fr', label: 'France' },
    ])
    expect(multi.rest.map((option) => option.value)).toEqual(['us', 'uk', 'de'])

    const single = filterSelectOptions(OPTIONS, '', {
      multiple: false,
      pinned: [],
      selected: ['jp'],
      optionsReady: true,
    })
    expect(single.pinned).toEqual([{ value: 'jp', label: 'jp', outsideFilter: true }])
    expect(single.rest.map((option) => option.value)).toEqual(['us', 'uk', 'de', 'fr'])

    const whileLoading = filterSelectOptions([], '', {
      multiple: true,
      pinned: [],
      selected: ['jp'],
      optionsReady: false,
    })
    expect(whileLoading.pinned).toEqual([])
    expect(whileLoading.all).toEqual([])
  })
})

describe('selectAllMatching', () => {
  test('counts unselected matches and merges them without duplicates', () => {
    const matching = OPTIONS.slice(0, 2)
    expect(unselectedMatchCount(matching, ['us'])).toBe(1)
    expect(unselectedMatchCount(matching, ['us', 'uk'])).toBe(0)
    expect(selectAllMatching(['de', 'us'], matching)).toEqual(['de', 'us', 'uk'])
  })

  test('respects the 100-value limit', () => {
    const existing = Array.from({ length: 99 }, (_, index) => `existing-${index}`)
    const matching: SelectOption[] = [
      { value: 'a', label: 'A' },
      { value: 'b', label: 'B' },
    ]
    const next = selectAllMatching(existing, matching)
    expect(next).toHaveLength(MAX_SELECT_VALUES)
    expect(next.at(-1)).toBe('a')
  })
})

describe('parsePastedList and applyPastedOptions', () => {
  test('ignores single-token pastes so normal search pasting works', () => {
    expect(parsePastedList('United States')).toBeNull()
    expect(parsePastedList('  us  ')).toBeNull()
    expect(applyPastedOptions('United States', OPTIONS, [])).toBeNull()
  })

  test('parses comma and newline separated lists and matches values or labels case-insensitively', () => {
    const pasted = applyPastedOptions('US, germany\nFRANCE\nunknown', OPTIONS, ['uk'])
    expect(pasted).toEqual({
      next: ['uk', 'us', 'de', 'fr'],
      matchedCount: 3,
      tokenCount: 4,
      capped: false,
      summary: 'Selected 3 of 4 pasted values',
    })
  })

  test('reports when no pasted values match without changing selection', () => {
    const pasted = applyPastedOptions('foo, bar', OPTIONS, ['us'])
    expect(pasted).toEqual({
      next: ['us'],
      matchedCount: 0,
      tokenCount: 2,
      capped: false,
      summary: 'No pasted values matched',
    })
  })

  test('caps pasted selections at 100 total values', () => {
    const existing = Array.from({ length: 98 }, (_, index) => `v${index}`)
    const options: SelectOption[] = [
      ...existing.map((value) => ({ value, label: value })),
      { value: 'new1', label: 'New 1' },
      { value: 'new2', label: 'New 2' },
      { value: 'new3', label: 'New 3' },
    ]
    const pasted = applyPastedOptions('new1, new2, new3', options, existing)
    expect(pasted?.next).toHaveLength(MAX_SELECT_VALUES)
    expect(pasted?.capped).toBe(true)
    expect(pasted?.matchedCount).toBe(2)
    expect(pasted?.summary).toBe('Selected 2 of 3 pasted values (100 max)')
  })

  test('matches exact option value before falling back to option label', () => {
    const options: SelectOption[] = [
      { value: 'region_1', label: 'US' },
      { value: 'us', label: 'United States' },
      { value: 'fr', label: 'France' },
    ]
    const pasted = applyPastedOptions('US, France', options, [])
    expect(pasted?.next).toEqual(['us', 'fr'])
    expect(pasted?.matchedCount).toBe(2)
  })

  test('handles null (none) options without colliding with literal "null" or "(none)" in keys, pinning, search, and paste', () => {
    expect(selectOptionKey(null)).not.toBe(selectOptionKey('null'))
    expect(selectOptionKey(null)).not.toBe(selectOptionKey('(none)'))

    const withBlanks: SelectOption[] = [
      { value: 'emea', label: 'EMEA' },
      { value: 'null', label: 'null' },
      { value: null, label: '(none)' },
    ]
    const pinned = filterSelectOptions(withBlanks, '', { multiple: true, pinned: [null] })
    expect(pinned.pinned).toEqual([{ value: null, label: '(none)' }])
    expect(pinned.rest.map((o) => o.value)).toEqual(['emea', 'null'])

    expect(unselectedMatchCount(withBlanks, [null])).toBe(2)
    expect(selectAllMatching([null], withBlanks)).toEqual([null, 'emea', 'null'])

    const pastedExclude = applyPastedOptions('(none), EMEA', withBlanks, [], 'exclude')
    expect(pastedExclude).toEqual({
      next: [null, 'emea'],
      matchedCount: 2,
      tokenCount: 2,
      capped: false,
      summary: 'Excluded 2 of 2 pasted values',
    })
  })
})
