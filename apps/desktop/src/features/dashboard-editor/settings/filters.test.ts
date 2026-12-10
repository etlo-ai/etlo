import { describe, expect, test } from 'bun:test'
import { withoutFilter } from '~/features/dashboard-editor/draft/draft'
import type { DashboardDef, DashboardFilter, WidgetData } from '~/lib/engine'
import {
  defaultEditorModel,
  defaultFromText,
  filterReaders,
  multiplePatch,
  stopsFilteringNote,
} from './filters'

const owner: DashboardFilter = { id: 'owner', label: 'Owner', type: 'select', options: 'select 1' }
const owners: DashboardFilter = { ...owner, multiple: true }
const amount: DashboardFilter = { id: 'amount', label: 'Above', type: 'number' }

const definition: DashboardDef = {
  id: 'sales',
  title: 'Sales',
  filters: [owner],
  blocks: [
    { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value' },
    { id: 'intro', type: 'text', markdown: '## Intro' },
    { id: 'by_owner', type: 'bar', title: 'By owner', sql: 'select 1' },
    { id: 'all_time', type: 'kpi', title: 'All time', sql: 'select 1 as value', ignoresFilters: true },
  ],
}

const result = (id: string, filters: string[]) => ({ id, filters }) as unknown as WidgetData

describe('the widgets that read a filter', () => {
  test("are the widgets whose draft results list it, in the document's order", () => {
    const results = [
      result('by_owner', ['owner', 'period']),
      result('won', ['owner']),
      result('all_time', []),
    ]
    expect(filterReaders(definition, results, 'owner').map((widget) => widget.id)).toEqual([
      'won',
      'by_owner',
    ])
  })

  test('are none before the draft has run', () => {
    expect(filterReaders(definition, undefined, 'owner')).toEqual([])
  })
})

describe('the note before removing a filter', () => {
  test('names the widgets that will stop filtering', () => {
    expect(stopsFilteringNote('Owner', ['Won'])).toBe('Won will stop filtering by Owner.')
    expect(stopsFilteringNote('Owner', ['Won', 'By owner', 'Stalled deals'])).toBe(
      'Won, By owner and Stalled deals will stop filtering by Owner.',
    )
  })

  test('says so when no widget reads it', () => {
    expect(stopsFilteringNote('Owner', [])).toBe(
      'No widget reads Owner, so nothing on the dashboard changes.',
    )
  })
})

describe("a filter's default as typed", () => {
  test('a select takes the text, and a multi-select the values between commas', () => {
    expect(defaultFromText(owner, 'Ada Lovelace')).toEqual({ value: 'Ada Lovelace' })
    expect(defaultFromText(owners, ' Ada, Grace ,')).toEqual({ value: ['Ada', 'Grace'] })
    expect(defaultEditorModel(owners)).toEqual({ kind: 'plain', text: '' })
    expect(defaultEditorModel({ ...owners, default: ['Ada', 'Grace'] })).toEqual({
      kind: 'plain',
      text: 'Ada, Grace',
    })
  })

  test('a number takes a number, and waits while the text is not one yet', () => {
    expect(defaultFromText(amount, '1000')).toEqual({ value: 1000 })
    expect(defaultFromText(amount, '-')).toBeNull()
    expect(defaultEditorModel({ ...amount, default: 1000 })).toEqual({ kind: 'plain', text: '1000' })
  })

  test('nothing typed is no default', () => {
    expect(defaultFromText(owner, '  ')).toEqual({ value: undefined })
    expect(defaultFromText(owners, ', ')).toEqual({ value: undefined })
    expect(defaultFromText(amount, '')).toEqual({ value: undefined })
  })

  test('classifies structured text, number, and select defaults separately from editable plain defaults', () => {
    const deal: DashboardFilter = { id: 'deal', label: 'Deal', type: 'text' }
    expect(defaultEditorModel({ ...deal, default: { op: 'contains', value: 'acme' } })).toEqual({
      kind: 'structured',
      summary: 'contains acme',
    })
    expect(defaultEditorModel({ ...amount, default: { op: 'between', min: 100, max: 500 } })).toEqual({
      kind: 'structured',
      summary: '100 – 500',
    })
    expect(defaultEditorModel({ ...amount, default: { op: 'is_empty' } })).toEqual({
      kind: 'structured',
      summary: 'is empty',
    })
    expect(defaultEditorModel({ ...owner, default: { exclude: ['Ada'] } })).toEqual({
      kind: 'structured',
      summary: 'not Ada',
    })
    expect(defaultEditorModel({ ...owner, default: [null] })).toEqual({
      kind: 'structured',
      summary: '(none)',
    })
    expect(defaultEditorModel({ ...owners, default: ['Ada', null] })).toEqual({
      kind: 'structured',
      summary: 'Ada, (none)',
    })
    expect(defaultEditorModel({ ...deal, default: 'acme' })).toEqual({ kind: 'plain', text: 'acme' })
  })
})

describe('switching a select between one value and several', () => {
  test('keeps its default as a list of one, and back as its first value', () => {
    expect(multiplePatch({ ...owner, default: 'Ada' }, true)).toEqual({ multiple: true, default: ['Ada'] })
    expect(multiplePatch({ ...owners, default: ['Ada', 'Grace'] }, false)).toEqual({
      multiple: undefined,
      default: 'Ada',
    })
    expect(multiplePatch(owner, true)).toEqual({ multiple: true, default: undefined })
  })
})

describe('pruning deleted filters from widget ignoresFilters', () => {
  test('withoutFilter prunes the deleted filter id from widget ignoresFilters arrays and drops empty arrays', () => {
    const withIgnores: DashboardDef = {
      id: 'sales',
      title: 'Sales',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] },
      ],
      blocks: [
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
        { id: 'note', type: 'text', markdown: 'Hello' },
      ],
    }
    const next = withoutFilter(withIgnores, 'period')
    expect(next.filters?.map((f) => f.id)).toEqual(['region'])
    const byId = (id: string) => next.blocks.find((block) => block.id === id)
    expect(byId('only_period')).not.toHaveProperty('ignoresFilters')
    expect(byId('both')).toMatchObject({ ignoresFilters: ['region'] })
    expect(byId('all')).toMatchObject({ ignoresFilters: true })
  })
})
