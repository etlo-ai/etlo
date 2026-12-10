import { expect, test } from 'bun:test'
import { compactRows, rowsOpenAtStart, settingNow } from './compact-settings'
import {
  createCompactSettingsDraft,
  draftWithoutOptions,
  editedChanges,
  fieldChange,
} from './compact-settings-draft-store'
import { ALL } from './field-options'
import type { ConfigField } from './setup-progress'

const fields: ConfigField[] = [
  { key: 'token', label: 'Token', type: 'secret', required: true },
  { key: 'host', label: 'Host', type: 'string', required: true },
  { key: 'port', label: 'Port', type: 'number', required: true },
  { key: 'archived', label: 'Archived', type: 'boolean' },
  { key: 'labels', label: 'Labels', type: 'list' },
  { key: 'repositories', label: 'Repositories', type: 'list', options: true },
  {
    key: 'mode',
    label: 'Mode',
    type: 'choice',
    choices: [
      { value: 'query', label: 'Query' },
      { value: 'replication', label: 'Replication' },
    ],
  },
]

test('opening rows seeds values for non-secrets, selections for option lists, and nothing for secrets', () => {
  const store = createCompactSettingsDraft(new Set())
  const savedConfig = {
    host: 'db.internal',
    port: 5432,
    labels: ['bug', 'docs'],
    repositories: ['acme/api'],
  }

  store.openRow(fields[0]!, 'existing')
  expect(store.getSnapshot().open.has('token')).toBe(true)
  expect(store.getSnapshot().values).toEqual({})

  store.openRow(fields[1]!, savedConfig.host)
  expect(store.getSnapshot().values).toEqual({ host: 'db.internal' })

  store.openRow(fields[4]!, savedConfig.labels)
  expect(store.getSnapshot().values.labels).toBe('bug\ndocs')

  store.openRow(fields[5]!, savedConfig.repositories)
  expect(store.getSnapshot().selections).toEqual({ repositories: ['acme/api'] })

  store.openRow(fields[5]!, undefined)
  expect(store.getSnapshot().selections).toEqual({ repositories: ALL })
})

test('openRows and closeRows batch updates in a single notification', () => {
  const store = createCompactSettingsDraft(new Set())
  let notifications = 0
  store.subscribe(() => {
    notifications++
  })

  store.openRows([], {})
  store.closeRows([])
  expect(notifications).toBe(0)

  store.openRows([fields[1]!, fields[2]!], { host: 'db.internal', port: 5432 })
  expect(notifications).toBe(1)
  expect([...store.getSnapshot().open]).toEqual(['host', 'port'])
  expect(store.getSnapshot().values).toEqual({ host: 'db.internal', port: '5432' })

  store.closeRows(['host', 'port'])
  expect(notifications).toBe(2)
  expect(store.getSnapshot().open.size).toBe(0)
  expect(store.getSnapshot().values).toEqual({})
})

test('closeRow clears open, value, and selection for that key only', () => {
  const store = createCompactSettingsDraft(new Set())
  store.openRow(fields[1]!, 'db.internal')
  store.openRow(fields[5]!, ['acme/api'])
  store.setValue('host', 'db2.internal')
  store.setSelection('repositories', ALL)

  store.closeRow('host')
  expect([...store.getSnapshot().open]).toEqual(['repositories'])
  expect(store.getSnapshot().values).toEqual({})
  expect(store.getSnapshot().selections).toEqual({ repositories: ALL })
})

test('confirmHosts deduplicates hosts and clearAfterSave resets edits while preserving confirmed hosts', () => {
  const store = createCompactSettingsDraft(new Set(['host']))
  let notifications = 0
  store.subscribe(() => {
    notifications++
  })

  store.setValue('host', 'db.internal')
  store.setValue('host', 'db.internal')
  store.confirmHosts(['db.internal:5432', 'bastion:22'])
  store.confirmHosts(['bastion:22'])
  expect(store.getSnapshot().confirmedHosts).toEqual(['db.internal:5432', 'bastion:22'])
  expect(notifications).toBe(2)

  store.clearAfterSave()
  expect(store.getSnapshot().open.size).toBe(0)
  expect(store.getSnapshot().values).toEqual({})
  expect(store.getSnapshot().selections).toEqual({})
  expect(store.getSnapshot().confirmedHosts).toEqual(['db.internal:5432', 'bastion:22'])

  store.clearAfterSave()
  expect(notifications).toBe(3)
})

test('editedChanges and draftWithoutOptions derive typed field values and omit option-backed fields', () => {
  const saved = {
    config: { host: 'db.internal', port: 5432, mode: 'query' },
    credentials: { token: true },
  }
  const initialRows = compactRows(null, fields, saved, {})
  const store = createCompactSettingsDraft(rowsOpenAtStart(initialRows))

  store.openRow(fields[0]!, undefined)
  store.setValue('token', '')
  store.openRow(fields[2]!, 5432)
  store.setValue('port', '5433')
  store.setValue('archived', 'true')
  store.setValue('labels', 'bug\n  docs \n')
  store.setSelection('repositories', ['acme/api'])
  store.openRow(fields[6]!, 'query')
  store.setValue('mode', 'replication')

  const state = store.getSnapshot()
  const rows = compactRows(null, fields, saved, state.values)
  const current = settingNow(saved, state.values)

  expect(fieldChange(fields[0]!, state, current)).toBeUndefined()
  expect(fieldChange(fields[1]!, state, current)).toBeUndefined()

  const changes = editedChanges(rows, state, current)
  expect(changes).toEqual({
    port: 5433,
    archived: true,
    labels: ['bug', 'docs'],
    repositories: ['acme/api'],
    mode: 'replication',
  })

  expect(draftWithoutOptions(fields, changes)).toEqual({
    port: 5433,
    archived: true,
    labels: ['bug', 'docs'],
    mode: 'replication',
  })
})

test('structured_list edits stay untouched when optional empty, seed from saved on openRow, and support add/edit/remove', () => {
  const reportsField: ConfigField = {
    key: 'custom_reports',
    label: 'Custom reports',
    type: 'structured_list',
    itemLabel: 'Custom report',
    fields: [
      { key: 'name', label: 'Report name', type: 'string', required: true },
      { key: 'metrics', label: 'Metrics', type: 'list', required: true, options: true },
      { key: 'lookback_days', label: 'Lookback days', type: 'number' },
      { key: 'include_deleted', label: 'Include deleted', type: 'boolean', default: false },
    ],
  }
  const all = [fields[0]!, reportsField]
  const emptySaved = { config: {}, credentials: { token: true } }
  const rows = compactRows(null, all, emptySaved, {})
  const store = createCompactSettingsDraft(rowsOpenAtStart(rows))

  expect(editedChanges(rows, store.getSnapshot(), settingNow(emptySaved, {}))).toEqual({})

  store.addStructuredItem(reportsField)
  store.setStructuredValue('custom_reports', 0, 'name', 'daily')
  store.setStructuredValue('custom_reports', 0, 'metrics', ['impressions', 'clicks'])
  store.setStructuredValue('custom_reports', 0, 'lookback_days', '14')

  const changes = editedChanges(rows, store.getSnapshot(), settingNow(emptySaved, {}))
  expect(changes).toEqual({
    custom_reports: [
      { name: 'daily', metrics: ['impressions', 'clicks'], lookback_days: 14, include_deleted: false },
    ],
  })
  expect(draftWithoutOptions(all, changes)).toEqual({})

  store.removeStructuredItem('custom_reports', 0)
  expect(editedChanges(rows, store.getSnapshot(), settingNow(emptySaved, {}))).toEqual({
    custom_reports: [],
  })

  const store2 = createCompactSettingsDraft(new Set())
  store2.openRow(reportsField, [{ name: 'saved_one', metrics: ['clicks'], include_deleted: true }])
  expect(store2.getSnapshot().structuredLists.custom_reports).toEqual([
    { name: 'saved_one', metrics: ['clicks'], lookback_days: '', include_deleted: true },
  ])
  store2.closeRow('custom_reports')
  expect(store2.getSnapshot().structuredLists).toEqual({})
})
