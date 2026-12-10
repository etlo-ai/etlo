import { expect, test } from 'bun:test'
import type { ConfigField } from '~/features/connectors/setup-progress'
import type { FormConnector } from '~/lib/engine'
import { reducerTester } from '~/lib/reducer-tester'
import {
  initialTableSettings,
  picksChanged,
  picksShown,
  saveErrorShown,
  savedPicks,
  tableChanges,
  tableSettingsReducer,
  type TableSettingsEvent,
} from './table-settings-reducer'

const tablesField: ConfigField = { key: 'tables', label: 'Tables', type: 'tables', required: true }

const postgres: FormConnector = {
  id: 'postgres',
  name: 'Postgres',
  description: '',
  category: null,
  configFields: [
    tablesField,
    { key: 'cursors', label: 'Cursor columns', type: 'cursors', required: false },
    { key: 'snapshotDays', label: 'Read in full every', type: 'snapshot-days', required: false },
  ],
  setup: null,
  hasIcon: false,
  hasAccount: false,
  hasTest: true,
  hasStreamTemplates: false,
  sourceRead: null,
  connectionString: null,
  streams: null,
}

const config = {
  tables: ['public.orders'],
  cursors: { 'public.orders': 'updated_at' },
  snapshotDays: { 'public.orders': 30 },
}

const saved = savedPicks(postgres, tablesField, config)

function settings(...events: TableSettingsEvent[]) {
  return reducerTester(tableSettingsReducer, initialTableSettings)
    .send(...events)
    .state()
}

const noEffects = () => undefined

test('the tables shown are the saved ones until one is picked, and nothing is changed or sent then', () => {
  const state = settings()
  expect(picksShown(state, saved)).toEqual({
    tables: ['public.orders'],
    cursors: { 'public.orders': 'updated_at' },
    snapshotDays: { 'public.orders': 30 },
  })
  expect(picksChanged(saved, picksShown(state, saved))).toBe(false)
})

test('a table ticked, a cursor named and how often it is read in full go into the changes saved under their fields', () => {
  const state = settings(
    { type: 'tables-picked', saved, tables: ['public.orders', 'public.customers'] },
    { type: 'cursor-picked', saved, table: 'public.customers', cursor: 'changed_at' },
    { type: 'snapshot-days-picked', saved, table: 'public.customers', days: 90 },
  )
  const shown = picksShown(state, saved)
  expect(picksChanged(saved, shown)).toBe(true)
  expect(tableChanges(postgres, tablesField, shown)).toEqual({
    tables: ['public.orders', 'public.customers'],
    cursors: { 'public.orders': 'updated_at', 'public.customers': 'changed_at' },
    snapshotDays: { 'public.orders': 30, 'public.customers': 90 },
  })
})

test('a table unticked takes its cursor and its full reads with it, and ticking it again brings them back', () => {
  const unticked = settings({ type: 'tables-picked', saved, tables: [] })
  expect(picksShown(unticked, saved)).toEqual({ tables: [], cursors: {}, snapshotDays: {} })
  const ticked = tableSettingsReducer(
    unticked,
    { type: 'tables-picked', saved, tables: ['public.orders'] },
    noEffects,
  )
  expect(picksShown(ticked, saved)).toEqual(saved)
  expect(picksChanged(saved, picksShown(ticked, saved))).toBe(false)
})

test('a cursor cleared takes how often its table is read in full with it', () => {
  const state = settings({ type: 'cursor-picked', saved, table: 'public.orders', cursor: null })
  expect(tableChanges(postgres, tablesField, picksShown(state, saved))).toEqual({
    tables: ['public.orders'],
    cursors: {},
    snapshotDays: {},
  })
})

test('a connector without cursor or full-read fields saves the tables alone', () => {
  const tablesOnly = { ...postgres, configFields: [tablesField] }
  const own = savedPicks(tablesOnly, tablesField, config)
  const state = settings({ type: 'tables-picked', saved: own, tables: ['public.customers'] })
  expect(tableChanges(tablesOnly, tablesField, picksShown(state, own))).toEqual({
    tables: ['public.customers'],
  })
})

test('the saved tables show again once the save of the picks shown lands', () => {
  const edited = settings({ type: 'tables-picked', saved, tables: ['public.customers'] })
  const landed = tableSettingsReducer(
    edited,
    { type: 'tables-saved', revision: edited.revision, source: 'Shop' },
    noEffects,
  )
  const savedNow = savedPicks(postgres, tablesField, { tables: ['public.customers'] })
  expect(picksShown(landed, savedNow)).toEqual(savedNow)
})

test('a pick made while a save was on its way stays once that save lands', () => {
  const sent = settings({ type: 'tables-picked', saved, tables: ['public.customers'] })
  const pickedAfter = tableSettingsReducer(
    sent,
    { type: 'tables-picked', saved, tables: ['public.customers', 'public.orders'] },
    noEffects,
  )
  const landed = tableSettingsReducer(
    pickedAfter,
    { type: 'tables-saved', revision: sent.revision, source: 'Shop' },
    noEffects,
  )
  expect(picksShown(landed, saved).tables).toEqual(['public.customers', 'public.orders'])
})

test("a save's refusal shows until a table, cursor or full read is picked again", () => {
  const sent = settings({ type: 'tables-picked', saved, tables: ['public.customers'] })
  const refused = {
    error: new Error('The role cannot read public.customers'),
    variables: { revision: sent.revision },
  }
  expect(saveErrorShown(sent, refused)).toBe('The role cannot read public.customers')
  const hostsConfirmed = tableSettingsReducer(
    sent,
    { type: 'hosts-confirmed', hosts: ['127.0.0.1'] },
    noEffects,
  )
  expect(saveErrorShown(hostsConfirmed, refused)).toBe('The role cannot read public.customers')
  for (const event of [
    { type: 'tables-picked', saved, tables: ['public.orders'] },
    { type: 'cursor-picked', saved, table: 'public.orders', cursor: null },
    { type: 'snapshot-days-picked', saved, table: 'public.orders', days: 7 },
  ] satisfies TableSettingsEvent[]) {
    expect(saveErrorShown(tableSettingsReducer(sent, event, noEffects), refused)).toBeNull()
  }
})

test('hosts confirmed for the table list are kept once each', () => {
  const state = settings(
    { type: 'hosts-confirmed', hosts: ['127.0.0.1', 'bastion.example.com'] },
    { type: 'hosts-confirmed', hosts: ['127.0.0.1'] },
  )
  expect(state.confirmedHosts).toEqual(['127.0.0.1', 'bastion.example.com'])
})

test('a save that lands says so, with the source it was for, even when a pick was made since', () => {
  const sent = settings({ type: 'tables-picked', saved, tables: ['public.customers'] })
  const told = reducerTester(tableSettingsReducer, sent).send(
    { type: 'tables-picked', saved, tables: ['public.orders'] },
    { type: 'tables-saved', revision: sent.revision, source: 'Shop' },
  )
  expect(told.effects()).toEqual([
    { type: 'show-toast', title: 'Saved the tables of Shop. They apply from the next sync.' },
  ])
})

test('how often a table without a cursor is read in full is saved, as for a followed partitioned table, and goes when the table is unticked', () => {
  const state = settings(
    { type: 'tables-picked', saved, tables: ['public.orders', 'public.readings'] },
    { type: 'snapshot-days-picked', saved, table: 'public.readings', days: 30 },
  )
  expect(tableChanges(postgres, tablesField, picksShown(state, saved))).toEqual({
    tables: ['public.orders', 'public.readings'],
    cursors: { 'public.orders': 'updated_at' },
    snapshotDays: { 'public.orders': 30, 'public.readings': 30 },
  })
  const unticked = tableSettingsReducer(
    state,
    { type: 'tables-picked', saved, tables: ['public.orders'] },
    noEffects,
  )
  expect(picksShown(unticked, saved).snapshotDays).toEqual({ 'public.orders': 30 })
})
