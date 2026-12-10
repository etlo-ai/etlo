import { describe, expect, test } from 'bun:test'
import { listValues } from '@etlo/connector-sdk'
import {
  accountLine,
  choiceShown,
  compactRows,
  narrowingNotice,
  removedItems,
  replicationChange,
  replicationSave,
  rowsOpenAtStart,
  selectionOf,
  settingNow,
} from './compact-settings'
import { TLS_FIELDS } from '@etlo/connector-sdk/tls-settings'
import { offeredChoices } from './choice-setting'
import { ALL } from './field-options'
import type { ConfigField, Setup } from './setup-progress'

const fields: ConfigField[] = [
  { key: 'token', label: 'Token', type: 'secret', required: true },
  { key: 'repositories', label: 'Repositories', type: 'list', required: true, options: true },
  { key: 'labels', label: 'Labels', type: 'list' },
  { key: 'start_date', label: 'Start date', type: 'string' },
  { key: 'webhook_secret', label: 'Webhook secret', type: 'secret' },
]

const setup: Setup = {
  steps: [
    { title: 'Open the settings', url: 'https://example.com/settings' },
    { title: 'Create a token', path: ['Developer settings', 'Tokens'], fields: ['token'] },
    { title: 'Choose repositories', fields: ['repositories'] },
  ],
  notes: [],
}

test("a saved source's settings are rows in the form's order, each summarised, the token as Saved and nothing saved as null", () => {
  const saved = {
    config: { repositories: ALL, labels: ['bug', 'docs'], start_date: '2024-01-01' },
    credentials: { token: true, webhook_secret: false },
  }
  const rows = compactRows(setup, fields, saved, {}).map(({ field, summary, action }) => [
    field.key,
    summary,
    action,
  ])
  expect(rows).toEqual([
    ['token', 'Saved', 'Replace'],
    ['repositories', 'All repositories', 'Change'],
    ['labels', 'bug, docs', 'Change'],
    ['start_date', '2024-01-01', 'Change'],
    ['webhook_secret', null, 'Replace'],
  ])
})

test('a setting with nothing saved opens on its input, and a saved one on its summary', () => {
  const rows = compactRows(
    setup,
    fields,
    {
      config: { repositories: ALL },
      credentials: { token: true, webhook_secret: false },
    },
    {},
  )
  expect([...rowsOpenAtStart(rows)]).toEqual(['labels', 'start_date', 'webhook_secret'])
})

test('a list typed by hand reads as the engine reads it, one value per line or comma', () => {
  for (const typed of ['acme/api\nacme/web, acme/docs', ' acme/api ,\n\nacme/web', 'acme/api', '', ' , ']) {
    expect(selectionOf(typed) ?? []).toEqual(listValues(typed))
  }
})

test('a selection reads as how many are selected, a list typed by hand as one too', () => {
  const credentials = { token: true }
  const chosen = compactRows(
    setup,
    fields,
    {
      config: { repositories: ['acme/api', 'acme/web'] },
      credentials,
    },
    {},
  )
  expect(chosen[1]?.summary).toBe('2 selected')
  const typed = compactRows(
    setup,
    fields,
    {
      config: { repositories: 'acme/api\nacme/web, acme/docs' },
      credentials,
    },
    {},
  )
  expect(typed[1]?.summary).toBe('3 selected')
})

test('a boolean setting reads as Yes or No, and opens on its box when nothing is saved', () => {
  const booleans: ConfigField[] = [
    { key: 'archived', label: 'Include archived', type: 'boolean' },
    { key: 'open_only', label: 'Open only', type: 'boolean', default: true },
  ]
  const summaries = (config: Record<string, unknown>) =>
    compactRows(undefined, booleans, { config, credentials: {} }, {}).map((row) => row.summary)
  expect(summaries({ archived: true, open_only: false })).toEqual(['Yes', 'No'])
  expect(summaries({})).toEqual([null, null])
})

test("a secret's guide is its step and the steps without inputs just before it", () => {
  const token = compactRows(setup, fields, { config: {}, credentials: {} }, {})[0]
  expect(token?.guide.map((step) => step.title)).toEqual(['Open the settings', 'Create a token'])
  const outside = compactRows(setup, fields, { config: {}, credentials: {} }, {}).at(-1)
  expect(outside?.guide).toEqual([])
})

test('narrowing a selection removes the values no longer chosen; widening to All removes none', () => {
  expect(removedItems(['a', 'b', 'c'], ['a'], [])).toEqual(['b', 'c'])
  expect(removedItems(['a', 'b'], ['a', 'x'], [])).toEqual(['b'])
  expect(removedItems(['a', 'b'], ALL, ['a', 'b', 'c'])).toEqual([])
  expect(removedItems(undefined, ['a'], ['a', 'b'])).toEqual([])
})

test('narrowing All removes the loaded options left unchosen', () => {
  expect(removedItems(ALL, ['a'], ['a', 'b', 'c'])).toEqual(['b', 'c'])
})

test('the narrowing notice names one removed item, and counts several', () => {
  const field = fields[1]!
  expect(narrowingNotice(field, [])).toBeNull()
  expect(narrowingNotice(field, ['acme/web'])).toBe(
    'Rows from acme/web will be marked deleted at the next sync.',
  )
  expect(narrowingNotice(field, ['acme/web', 'acme/docs', 'acme/ops'])).toBe(
    'Rows from 3 removed repositories will be marked deleted at the next sync.',
  )
})

test("a replaced token's account is Connected as when it is the source's, and named as another one when not", () => {
  const acme = { id: '583231', label: 'acme' }
  expect(accountLine(acme, undefined)).toEqual({ connected: 'acme' })
  expect(accountLine(acme, { id: '583231', label: 'acme-renamed' })).toEqual({ connected: 'acme-renamed' })
  expect(accountLine(acme, { id: '99', label: 'globex' })).toEqual({
    different: 'This token belongs to globex, not acme; add a new source for that account.',
  })
})

test('test settings and a source added before accounts were read have no saved account to compare a token with', () => {
  expect(accountLine(undefined, { id: '99', label: 'globex' })).toEqual({ connected: 'globex' })
  expect(accountLine(undefined, undefined)).toBeNull()
})

test("a database source's tables and their cursor columns and how often they are read in full have a tab of their own, so they are no row of its connection", () => {
  const database: ConfigField[] = [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'tables', label: 'Tables', type: 'tables', required: true },
    { key: 'cursors', label: 'Cursor columns', type: 'cursors' },
    { key: 'snapshotDays', label: 'Read in full every', type: 'snapshot-days' },
  ]
  const saved = {
    config: {
      host: 'db',
      tables: ['public.orders'],
      cursors: { 'public.orders': 'updated_at' },
      snapshotDays: { 'public.orders': 30 },
    },
    credentials: {},
  }
  expect(compactRows(null, database, saved, {}).map((row) => row.field.key)).toEqual(['host'])
})

describe("a source's choice", () => {
  const database: ConfigField[] = [
    { key: 'host', label: 'Host', type: 'string', required: true },
    {
      key: 'tls',
      label: 'TLS',
      type: 'choice',
      choices: [
        { value: 'verified', label: 'Verified' },
        { value: 'unverified', label: 'Encrypted, not verified' },
        { value: 'off', label: 'Off', localOnly: { hostKey: 'host', defaultForLocalHost: true } },
      ],
    },
    { key: 'caFile', label: 'CA file', type: 'path', shownFor: { key: 'tls', value: 'verified' } },
  ]
  const rowsOf = (config: Record<string, unknown>, edited: Record<string, string> = {}) =>
    compactRows(null, database, { config, credentials: {} }, edited).map((row) => [
      row.field.key,
      row.summary,
    ])

  test('is never marked optional, since it always holds one of its choices', () => {
    const rows = compactRows(null, database, { config: { host: 'localhost' }, credentials: {} }, {})
    expect(rows.map((row) => [row.field.key, row.optional])).toEqual([
      ['host', false],
      ['tls', false],
      ['caFile', true],
    ])
  })

  test('reads as the label of what is chosen, its first choice when nothing was saved', () => {
    expect(rowsOf({ host: 'localhost', tls: 'off' })).toEqual([
      ['host', 'localhost'],
      ['tls', 'Off'],
    ])
    expect(rowsOf({ host: 'db.example.com', caFile: '/ca.pem' })).toEqual([
      ['host', 'db.example.com'],
      ['tls', 'Verified'],
      ['caFile', '/ca.pem'],
    ])
  })

  test('leaves out the rows of fields shown for another choice, as it is saved or as it is being changed', () => {
    expect(rowsOf({ host: 'db.example.com', tls: 'unverified' }).map(([key]) => key)).toEqual(['host', 'tls'])
    const edited = rowsOf({ host: 'db.example.com', tls: 'verified' }, { tls: 'unverified' })
    expect(edited.map(([key]) => key)).toEqual(['host', 'tls'])
  })

  test('offers a choice for a local address only while the host, saved or being changed, is one', () => {
    const tls = database[1]!
    const offered = (config: Record<string, unknown>, edited: Record<string, string>) =>
      offeredChoices(tls, settingNow({ config, credentials: {} }, edited)).map((choice) => choice.value)
    expect(offered({ host: 'localhost' }, {})).toEqual(['verified', 'unverified', 'off'])
    expect(offered({ host: 'localhost' }, { host: 'db.example.com' })).toEqual(['verified', 'unverified'])
  })
})

describe("turning logical replication on or off in a saved source's settings", () => {
  const sourceRead = { key: 'changes', value: 'replication', databaseBy: ['host', 'database'] }
  const names = { slot: 'etlo_a1', publication: 'etlo_a1' }
  const approved = { status: 'approved' as const, names }
  const notApproved = { status: 'not-approved' as const }

  test('is a change only when the choice crosses the value that chooses replication', () => {
    expect(replicationChange(sourceRead, { changes: 'query' }, { changes: 'replication' })).toBe('turned on')
    expect(replicationChange(sourceRead, { changes: 'replication' }, { changes: 'query' })).toBe('turned off')
    expect(replicationChange(sourceRead, { changes: 'replication' }, { changes: 'replication' })).toBe('none')
    expect(replicationChange(sourceRead, { changes: 'query' }, {})).toBe('none')
    expect(replicationChange(null, { changes: 'query' }, { changes: 'replication' })).toBe('none')
  })

  test('moving a replicated source to another database, or another server, asks for the approval again', () => {
    const replicated = { changes: 'replication', host: 'db', database: 'shop' }
    expect(replicationChange(sourceRead, replicated, { database: 'stock' })).toBe('moved')
    expect(replicationChange(sourceRead, replicated, { host: 'db2', changes: 'replication' })).toBe('moved')
    expect(replicationChange(sourceRead, replicated, { database: 'shop', user: 'reader' })).toBe('none')
    expect(replicationChange(sourceRead, { ...replicated, changes: 'query' }, { database: 'stock' })).toBe(
      'none',
    )
    expect(replicationChange(sourceRead, replicated, { database: 'stock', changes: 'query' })).toBe(
      'turned off',
    )
  })

  test('turning it on, or moving it, saves only once the statements are approved, and sends the approved names', () => {
    for (const change of ['turned on', 'moved'] as const) {
      expect(replicationSave(change, notApproved)).toEqual({ status: 'waits for approval' })
      expect(replicationSave(change, approved)).toEqual({ status: 'ready', approval: approved })
    }
  })

  test('turning it off, or leaving it, sends no approval, whatever was ticked before', () => {
    expect(replicationSave('turned off', approved)).toEqual({ status: 'ready', approval: { status: 'none' } })
    expect(replicationSave('none', approved)).toEqual({ status: 'ready', approval: { status: 'none' } })
  })
})

test('a closed choice row names its saved choice, not one an edit elsewhere makes the only one offered', () => {
  const tls = TLS_FIELDS[0]
  if (!tls) throw new Error('TLS has no fields')
  const saved = { config: { host: 'localhost', tls: 'off' }, credentials: {} }
  const movedHost = { host: 'db.example.com' }
  expect(choiceShown(tls, saved, movedHost, new Set(['host']))?.value).toBe('off')
  expect(choiceShown(tls, saved, movedHost, new Set(['host', 'tls']))?.value).toBe('verified')
})

test('a structured_list setting summarises its saved count and starts open when empty', () => {
  const reports: ConfigField[] = [
    {
      key: 'custom_reports',
      label: 'Custom reports',
      type: 'structured_list',
      itemLabel: 'Custom report',
      fields: [{ key: 'name', label: 'Report name', type: 'string', required: true }],
    },
  ]
  const emptyRows = compactRows(null, reports, { config: {}, credentials: {} }, {})
  expect(emptyRows[0]?.summary).toBeNull()
  expect([...rowsOpenAtStart(emptyRows)]).toEqual(['custom_reports'])

  const savedRows = compactRows(
    null,
    reports,
    { config: { custom_reports: [{ name: 'daily' }, { name: 'weekly' }] }, credentials: {} },
    {},
  )
  expect(savedRows[0]?.summary).toBe('2 configured')
  expect([...rowsOpenAtStart(savedRows)]).toEqual([])
})
