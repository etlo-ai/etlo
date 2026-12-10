import { describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { applyDraftEdit } from './draft-edits.ts'

const draft: DashboardDef = {
  id: 'sales',
  title: 'Sales',
  filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_90_days' }],
  blocks: [
    { id: 'intro', type: 'text', markdown: '## This period' },
    { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value', format: 'currency' },
    { id: 'monthly', type: 'bar', title: 'Monthly', sql: 'select 1 as m, 2 as v', x: 'm', y: 'v' },
  ],
}

const ids = (definition: DashboardDef) => definition.blocks.map((block) => block.id)

describe('a block edit on the draft', () => {
  test('add puts the block before the one named, or at the end, and runs only it', () => {
    const block = { id: 'deals', type: 'kpi' as const, title: 'Deals', sql: 'select 3 as value' }
    const before = applyDraftEdit(draft, { kind: 'add', block, before: 'monthly' })
    expect(ids(before.definition)).toEqual(['intro', 'won', 'deals', 'monthly'])
    expect(before).toMatchObject({ changed: ['deals'], run: ['deals'] })
    expect(ids(applyDraftEdit(draft, { kind: 'add', block }).definition).at(-1)).toBe('deals')
  })

  test('add refuses an id the draft already has', () => {
    const block = { id: 'won', type: 'text' as const, markdown: 'Hi' }
    expect(() => applyDraftEdit(draft, { kind: 'add', block })).toThrow(
      'The draft already has a block "won"; give the new block an id of its own',
    )
  })

  test('update merges the fields it sets, clears the ones set to null, and keeps the rest', () => {
    const edit = applyDraftEdit(draft, {
      kind: 'update',
      id: 'won',
      set: { type: 'kpi', goal: 10_000_000, format: null },
    })
    expect(edit.definition.blocks[1]).toEqual({
      id: 'won',
      type: 'kpi',
      title: 'Won',
      sql: 'select 1 as value',
      goal: 10_000_000,
    })
    expect(edit).toMatchObject({ changed: ['won'], run: ['won'] })
    expect(draft.blocks[1]).toMatchObject({ format: 'currency' })
  })

  test('update writes a text block only when it changes its markdown', () => {
    const resized = applyDraftEdit(draft, { kind: 'update', id: 'intro', set: { width: 'half' } })
    expect([resized.changed, resized.written]).toEqual([['intro'], []])
    const rewritten = applyDraftEdit(draft, { kind: 'update', id: 'intro', set: { markdown: '## Now' } })
    expect([rewritten.changed, rewritten.written]).toEqual([['intro'], ['intro']])
  })

  test("update keeps a block's id and its kind: text stays text, a widget a widget", () => {
    expect(() => applyDraftEdit(draft, { kind: 'update', id: 'won', set: { id: 'won_2' } })).toThrow(
      'A block keeps its id',
    )
    expect(() => applyDraftEdit(draft, { kind: 'update', id: 'intro', set: { type: 'bar' } })).toThrow(
      'A text block stays a text block',
    )
    expect(() => applyDraftEdit(draft, { kind: 'update', id: 'won', set: { type: 'text' } })).toThrow(
      'A widget stays a widget',
    )
  })

  test('move puts a block before another, or last; remove takes it out; neither runs a widget', () => {
    const moved = applyDraftEdit(draft, { kind: 'move', id: 'monthly', before: 'intro' })
    expect(ids(moved.definition)).toEqual(['monthly', 'intro', 'won'])
    expect(moved).toMatchObject({ changed: ['monthly'], run: [] })
    expect(ids(applyDraftEdit(draft, { kind: 'move', id: 'intro' }).definition)).toEqual([
      'won',
      'monthly',
      'intro',
    ])
    const removed = applyDraftEdit(draft, { kind: 'remove', id: 'won' })
    expect(ids(removed.definition)).toEqual(['intro', 'monthly'])
    expect(removed).toMatchObject({ changed: [], run: [] })
  })

  test('an unknown block is refused with the ids the draft has', () => {
    const message = 'The draft has no block "nope"; its blocks are intro, won, monthly'
    expect(() => applyDraftEdit(draft, { kind: 'remove', id: 'nope' })).toThrow(message)
    expect(() => applyDraftEdit(draft, { kind: 'update', id: 'nope', set: {} })).toThrow(message)
    expect(() => applyDraftEdit(draft, { kind: 'move', id: 'won', before: 'nope' })).toThrow(message)
  })

  test('settings change the title alone without running anything', () => {
    const titled = applyDraftEdit(draft, { kind: 'settings', title: '  Pipeline ' })
    expect(titled.definition.title).toBe('Pipeline')
    const described = applyDraftEdit({ ...draft, description: 'Old' }, { kind: 'settings', description: '' })
    expect(described.definition).not.toHaveProperty('description')
    expect(titled).toMatchObject({ changed: [], filters: [], run: [] })
    expect(() => applyDraftEdit(draft, { kind: 'settings', title: ' ' })).toThrow(
      'A dashboard needs a title; type one',
    )
    expect(() => applyDraftEdit(draft, { kind: 'settings', title: 'Line one\nLine two' })).toThrow(
      'A dashboard title is one line; remove the line breaks',
    )
  })

  test('a new filter goes in last or before the one named, leaving the others as they are, and runs every widget', () => {
    const stage = { id: 'stage', label: 'Stage', type: 'select' as const, options: ['Won', 'Lost'] }
    const added = applyDraftEdit(draft, { kind: 'filter', filter: stage })
    expect(added.definition.filters).toEqual([...draft.filters!, stage])
    expect(added).toMatchObject({ changed: [], filters: ['stage'], run: 'all' })
    const first = applyDraftEdit(draft, { kind: 'filter', filter: stage, before: 'period' })
    expect(first.definition.filters?.map((filter) => filter.id)).toEqual(['stage', 'period'])
  })

  test('a filter of an id the draft has replaces that one in its place', () => {
    const owner = { id: 'owner', label: 'Owner', type: 'text' as const }
    const withOwner = { ...draft, filters: [...draft.filters!, owner] }
    const period = { id: 'period', label: 'Closed', type: 'date_range' as const, default: 'last_30_days' }
    const replaced = applyDraftEdit(withOwner, { kind: 'filter', filter: period })
    expect(replaced.definition.filters).toEqual([period, owner])
    expect(replaced.filters).toEqual(['period'])
  })

  test('remove_filter takes one filter out, and an unknown one is refused with the filters there are', () => {
    const removed = applyDraftEdit(draft, { kind: 'removeFilter', id: 'period' })
    expect(removed.definition.filters).toEqual([])
    expect(removed).toMatchObject({ changed: [], filters: [], run: 'all' })
    expect(() => applyDraftEdit(draft, { kind: 'removeFilter', id: 'nope' })).toThrow(
      'The draft has no filter "nope"; its filters are period',
    )
    expect(() =>
      applyDraftEdit(draft, {
        kind: 'filter',
        filter: { id: 'x', label: 'X', type: 'text' },
        before: 'nope',
      }),
    ).toThrow('The draft has no filter "nope"')
  })

  test('names what it touched as the chat shows it: the block or filter by its title, never its id', () => {
    expect(applyDraftEdit(draft, { kind: 'update', id: 'monthly', set: { type: 'line' } }).title).toBe(
      'Monthly',
    )
    expect(applyDraftEdit(draft, { kind: 'remove', id: 'won' }).title).toBe('Won')
    expect(applyDraftEdit(draft, { kind: 'move', id: 'intro' }).title).toBe('This period')
    const stage = { id: 'stage', label: 'Stage', type: 'text' as const }
    expect(applyDraftEdit(draft, { kind: 'filter', filter: stage }).title).toBe('Stage')
    expect(applyDraftEdit(draft, { kind: 'removeFilter', id: 'period' }).title).toBe('Period')
    expect(applyDraftEdit(draft, { kind: 'settings', title: 'Pipeline' }).title).toBe('Pipeline')
  })

  test('names a text block by the words of its first line, without its emphasis, and its live values as written', () => {
    const block = {
      id: 'summary',
      type: 'text' as const,
      markdown: '**Won revenue** is {{won_revenue.value}}, _up_ ~~a lot~~ on `last_year`.',
    }
    expect(applyDraftEdit(draft, { kind: 'add', block }).title).toBe(
      'Won revenue is {{won_revenue.value}}, up a lot on last_year.',
    )
  })

  test('settings edit sets and clears syncColors and seriesColors', () => {
    const enabled = applyDraftEdit(draft, {
      kind: 'settings',
      syncColors: true,
      seriesColors: { Enterprise: 'chart-2' },
    })
    expect(enabled.definition.syncColors).toBe(true)
    expect(enabled.definition.seriesColors).toEqual({ Enterprise: 'chart-2' })

    const disabled = applyDraftEdit(enabled.definition, {
      kind: 'settings',
      syncColors: false,
      seriesColors: null,
    })
    expect(disabled.definition.syncColors).toBeUndefined()
    expect(disabled.definition.seriesColors).toBeUndefined()

    const emptied = applyDraftEdit(enabled.definition, {
      kind: 'settings',
      seriesColors: {},
    })
    expect(emptied.definition.seriesColors).toBeUndefined()
  })

  test('removeFilter prunes the removed filter id from widget ignoresFilters arrays and drops empty arrays', () => {
    const withIgnores: DashboardDef = {
      ...draft,
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_90_days' },
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'NA'] },
      ],
      blocks: [
        { id: 'intro', type: 'text', markdown: '## This period' },
        {
          id: 'only_period',
          type: 'kpi',
          title: 'Only Period',
          sql: 'select 1 as value',
          ignoresFilters: ['period'],
        },
        {
          id: 'both',
          type: 'kpi',
          title: 'Both',
          sql: 'select 1 as value',
          ignoresFilters: ['period', 'region'],
        },
        { id: 'all', type: 'kpi', title: 'All', sql: 'select 1 as value', ignoresFilters: true },
      ],
    }

    const removed = applyDraftEdit(withIgnores, { kind: 'removeFilter', id: 'period' })
    const byId = (id: string) => removed.definition.blocks.find((block) => block.id === id)
    expect(byId('only_period')).not.toHaveProperty('ignoresFilters')
    expect(byId('both')).toMatchObject({ ignoresFilters: ['region'] })
    expect(byId('all')).toMatchObject({ ignoresFilters: true })
  })
})
