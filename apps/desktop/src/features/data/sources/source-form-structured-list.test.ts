import { expect, test } from 'bun:test'
import type { ConfigField } from '~/features/connectors/setup-progress'
import type { FormConnector } from '~/lib/engine'
import {
  activeStructuredLists,
  initialSourceForm,
  pageReady,
  sourceConfig,
  sourceFormReducer,
  structuredListAt,
  typedSettings,
  type SourceFormEvent,
} from './source-form-reducer'

const reportsField: ConfigField = {
  key: 'custom_reports',
  label: 'Custom reports',
  type: 'structured_list',
  itemLabel: 'Custom report',
  fields: [
    { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
    { key: 'level', label: 'Level', type: 'string', required: true, options: true },
    { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
    { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: false },
  ],
}

const adsConnector: FormConnector = {
  id: 'ads',
  name: 'Ads',
  description: 'Ad reports',
  category: 'marketing',
  configFields: [{ key: 'token', label: 'API token', type: 'secret', required: true }, reportsField],
  setup: null,
  hasIcon: false,
  hasAccount: false,
  hasTest: false,
  hasStreamTemplates: false,
  sourceRead: null,
  connectionString: null,
  streams: null,
}

const noOptions = {
  collapsed: () => null,
  picker: () => ({ locked: false, loading: false, load: undefined, error: undefined }),
  unusable: new Set<string>(),
}

function run(...events: SourceFormEvent[]) {
  let state = initialSourceForm
  for (const event of events) {
    state = sourceFormReducer(state, event, () => {})
  }
  if (!state.form) throw new Error('expected an open form')
  return state.form
}

test('an optional structured_list starts empty in Add Source and allows skipping without entries', () => {
  const form = run(
    { type: 'dialog-opened', connector: adsConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
  )
  expect(structuredListAt(form, 'custom_reports')).toEqual([])
  expect([...activeStructuredLists(form)]).toEqual([])
  expect(pageReady(form, noOptions)).toBe(true)
  expect(sourceConfig(form, noOptions)).toEqual({ token: 'tok-1', custom_reports: [] })
  expect(typedSettings(form)).toEqual({ token: 'tok-1' })
})

test('adding, editing and removing entries updates activeStructuredLists and sourceConfig', () => {
  const added = run(
    { type: 'dialog-opened', connector: adsConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
    { type: 'structured-item-added', field: reportsField },
    { type: 'structured-value-changed', key: 'custom_reports', index: 0, subKey: 'name', value: 'daily' },
    { type: 'structured-value-changed', key: 'custom_reports', index: 0, subKey: 'level', value: 'campaign' },
    {
      type: 'structured-value-changed',
      key: 'custom_reports',
      index: 0,
      subKey: 'metrics',
      value: ['impressions', 'custom_roas'],
    },
  )
  expect([...activeStructuredLists(added)]).toEqual(['custom_reports'])
  expect(sourceConfig(added, noOptions)).toEqual({
    token: 'tok-1',
    custom_reports: [
      {
        name: 'daily',
        level: 'campaign',
        metrics: ['impressions', 'custom_roas'],
        include_deleted: false,
      },
    ],
  })

  const removed = run(
    { type: 'dialog-opened', connector: adsConnector },
    { type: 'structured-item-added', field: reportsField },
    { type: 'structured-item-removed', key: 'custom_reports', index: 0 },
  )
  expect(structuredListAt(removed, 'custom_reports')).toEqual([])
  expect([...activeStructuredLists(removed)]).toEqual([])
})

test('a required structured_list starts with one entry and blocks pageReady until required sub-fields are filled', () => {
  const requiredField: ConfigField = { ...reportsField, required: true }
  const requiredConnector: FormConnector = {
    ...adsConnector,
    configFields: [adsConnector.configFields[0]!, requiredField],
  }
  const initial = run(
    { type: 'dialog-opened', connector: requiredConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
  )
  expect(structuredListAt(initial, 'custom_reports')).toHaveLength(1)
  expect(pageReady(initial, noOptions)).toBe(false)

  const filled = run(
    { type: 'dialog-opened', connector: requiredConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
    { type: 'structured-value-changed', key: 'custom_reports', index: 0, subKey: 'name', value: 'daily' },
    { type: 'structured-value-changed', key: 'custom_reports', index: 0, subKey: 'level', value: 'campaign' },
    {
      type: 'structured-value-changed',
      key: 'custom_reports',
      index: 0,
      subKey: 'metrics',
      value: ['clicks'],
    },
  )
  expect(pageReady(filled, noOptions)).toBe(true)
})
