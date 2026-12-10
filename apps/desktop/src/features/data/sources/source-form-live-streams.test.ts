import { expect, test } from 'bun:test'
import { EngineError, type FormConnector } from '~/lib/engine'
import type { StreamsLoad } from '../database/stream-selection'
import {
  initialSourceForm,
  pageReady,
  sourceFormReducer,
  type SourceFormEffect,
  type SourceFormEvent,
} from './source-form-reducer'
import { discoverStreams } from './use-source-streams'

const sheetsConnector: FormConnector = {
  id: 'sheets',
  name: 'Sheets',
  description: 'Spreadsheet tabs',
  category: 'other',
  configFields: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
  setup: null,
  hasIcon: false,
  hasAccount: false,
  hasTest: false,
  hasStreamTemplates: true,
  sourceRead: null,
  connectionString: null,
  streams: [],
}

const noOptions = {
  collapsed: () => null,
  picker: () => ({ locked: false, loading: false, load: undefined, error: undefined }),
  unusable: new Set<string>(),
}

function run(...events: SourceFormEvent[]) {
  let state = initialSourceForm
  const effects: SourceFormEffect[] = []
  for (const event of events) {
    state = sourceFormReducer(state, event, (effect) => effects.push(effect))
  }
  return { state, effects }
}

const loadedOptIn: StreamsLoad = {
  status: 'loaded',
  streams: [
    {
      name: 'order',
      syncMode: 'snapshot',
      primaryKey: ['id'],
      columns: 2,
      defaultSelected: false,
      enabled: false,
      templateId: 'tab',
      unavailable: null,
    },
    {
      name: 'draft',
      syncMode: 'snapshot',
      primaryKey: ['id'],
      columns: 2,
      defaultSelected: false,
      enabled: false,
      templateId: 'tab',
      unavailable: null,
    },
  ],
}

test('pageReady blocks Add Source while live streams are loading, unconfirmed, failed, or have zero opt-in streams checked', () => {
  const { state } = run(
    { type: 'dialog-opened', connector: sheetsConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
  )
  const form = state.form!
  expect(pageReady(form, noOptions, { status: 'locked' })).toBe(false)
  expect(pageReady(form, noOptions, { status: 'loading' })).toBe(false)
  expect(pageReady(form, noOptions, { status: 'unconfirmed', hosts: ['127.0.0.1'] })).toBe(false)
  expect(pageReady(form, noOptions, { status: 'failed', message: 'boom' })).toBe(false)
  expect(pageReady(form, noOptions, loadedOptIn)).toBe(false)

  const ticked = run(
    { type: 'dialog-opened', connector: sheetsConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
    { type: 'stream-toggled', name: 'order', checked: true, defaultSelected: false },
  )
  expect(pageReady(ticked.state.form!, noOptions, loadedOptIn)).toBe(true)
})

test('submitting a dynamic source sends opt-in enabled picks and strips picks for removed streams', () => {
  const { state, effects } = run(
    { type: 'dialog-opened', connector: sheetsConnector },
    { type: 'setting-changed', key: 'token', value: 'tok-1' },
    { type: 'stream-toggled', name: 'order', checked: true, defaultSelected: false },
    { type: 'stream-toggled', name: 'removed_report', checked: false, defaultSelected: true },
    { type: 'submitted', config: { token: 'tok-1' }, visibleStreams: ['order', 'draft'] },
  )
  const checkHosts = effects.find((effect) => effect.type === 'check-hosts')
  expect(checkHosts).toBeDefined()
  const finalEffects: SourceFormEffect[] = []
  sourceFormReducer(
    state,
    {
      type: 'hosts-checked',
      revision: state.revision,
      config: { token: 'tok-1' },
      reach: { hosts: [], scriptHosts: [], posts: [] },
    },
    (effect) => finalEffects.push(effect),
  )
  expect(finalEffects).toEqual([
    {
      type: 'add-source',
      call: {
        formId: state.formId,
        connector: 'sheets',
        input: {
          name: 'Sheets',
          config: { token: 'tok-1' },
          scheduleMinutes: 60,
          streams: { order: { enabled: true } },
          confirmedHosts: [],
          confirmedScriptHosts: [],
          approvedPosts: [],
        },
      },
    },
  ])
})

test('toggling a stream leaves an in-flight host check standing', () => {
  const { state } = run(
    { type: 'dialog-opened', connector: sheetsConnector },
    { type: 'submitted', config: { token: 'tok-1' } },
  )
  const asked = state.revision
  const afterToggle = sourceFormReducer(
    state,
    { type: 'stream-toggled', name: 'order', checked: true, defaultSelected: false },
    () => {},
  )
  expect(afterToggle.revision).toBe(asked)
})

test('discoverStreams strips secret fields before calling sources.hosts on 409', async () => {
  const hostCalls: { connector: string; config: Record<string, unknown> }[] = []
  const fields: FormConnector['configFields'] = [
    { key: 'url', label: 'URL', type: 'string', required: true },
    { key: 'token', label: 'Token', type: 'secret', required: true },
  ]
  const load = await discoverStreams(
    {
      connector: 'sheets',
      config: { url: 'http://127.0.0.1:47821', token: 'SUPER_SECRET_TOKEN' },
      confirmedHosts: [],
      source: undefined,
    },
    fields,
    {
      streams: async () => {
        throw new EngineError('Confirm host', 409)
      },
      hosts: async (input) => {
        hostCalls.push(input)
        return {
          hosts: [{ host: '127.0.0.1', kind: 'typed', name: '127.0.0.1' }],
          scriptHosts: [],
          posts: [],
        }
      },
    },
  )
  expect(load).toEqual({ status: 'unconfirmed', hosts: ['127.0.0.1'] })
  expect(hostCalls).toEqual([{ connector: 'sheets', config: { url: 'http://127.0.0.1:47821' } }])
})
