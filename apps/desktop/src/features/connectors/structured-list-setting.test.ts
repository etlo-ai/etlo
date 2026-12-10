import { expect, test } from 'bun:test'
import type { ConfigField } from './setup-progress'
import {
  draftEntriesFromSaved,
  emptyStructuredEntry,
  structuredListConfigValue,
  structuredListFilled,
  structuredListSummary,
} from './structured-list-setting'

const reportsField: ConfigField = {
  key: 'custom_reports',
  label: 'Custom reports',
  type: 'structured_list',
  itemLabel: 'Custom report',
  fields: [
    { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
    { key: 'level', label: 'Level', type: 'string', required: true, options: true },
    { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
    { key: 'breakdowns', label: 'Breakdowns', type: 'list' },
    { key: 'lookback_days', label: 'Lookback days', type: 'number' },
    { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: true },
  ],
}

test('emptyStructuredEntry seeds defaults per sub-field type', () => {
  expect(emptyStructuredEntry(reportsField)).toEqual({
    name: '',
    level: '',
    metrics: [],
    breakdowns: '',
    lookback_days: '',
    include_deleted: true,
  })
})

test('draftEntriesFromSaved converts stored config entries into form drafts', () => {
  expect(draftEntriesFromSaved(reportsField, undefined)).toEqual([])
  expect(
    draftEntriesFromSaved(reportsField, [
      {
        name: 'daily',
        level: 'campaign',
        metrics: ['impressions', 'clicks'],
        breakdowns: ['age', 'gender'],
        lookback_days: 14,
        include_deleted: false,
      },
    ]),
  ).toEqual([
    {
      name: 'daily',
      level: 'campaign',
      metrics: ['impressions', 'clicks'],
      breakdowns: 'age\ngender',
      lookback_days: '14',
      include_deleted: false,
    },
  ])
})

test('structuredListConfigValue converts drafts to normalized engine config entries and applies collapsed single options', () => {
  const entries = [
    {
      name: ' daily_roas ',
      level: '',
      metrics: ['impressions', 'custom_roas'],
      breakdowns: 'age\n gender ',
      lookback_days: '30',
      include_deleted: false,
    },
  ]
  const value = structuredListConfigValue(reportsField, entries, (key) =>
    key === 'custom_reports.level' ? { value: 'campaign' } : null,
  )
  expect(value).toEqual([
    {
      name: 'daily_roas',
      level: 'campaign',
      metrics: ['impressions', 'custom_roas'],
      breakdowns: ['age', 'gender'],
      lookback_days: 30,
      include_deleted: false,
    },
  ])
})

test('structuredListFilled requires at least one entry and all required sub-fields filled', () => {
  expect(structuredListFilled(reportsField, [])).toBe(false)
  expect(structuredListFilled(reportsField, [emptyStructuredEntry(reportsField)])).toBe(false)
  expect(
    structuredListFilled(reportsField, [
      { ...emptyStructuredEntry(reportsField), name: 'daily', level: 'campaign', metrics: ['clicks'] },
    ]),
  ).toBe(true)
})

test('structuredListSummary reports count when saved and null when empty', () => {
  expect(structuredListSummary(undefined)).toBeNull()
  expect(structuredListSummary([])).toBeNull()
  expect(structuredListSummary([{ name: 'a' }])).toBe('1 configured')
  expect(structuredListSummary([{ name: 'a' }, { name: 'b' }])).toBe('2 configured')
})
