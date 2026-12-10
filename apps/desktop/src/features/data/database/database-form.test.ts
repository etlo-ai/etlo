import { describe, expect, test } from 'bun:test'
import { TLS_FIELDS } from '@etlo/connector-sdk/tls-settings'
import { TUNNEL_FIELDS } from '@etlo/connector-sdk/tunnel-settings'
import type { ConfigField } from '~/features/connectors/setup-progress'
import {
  addressSummary,
  connectionRows,
  databaseSections,
  groupEditing,
  networkIncomplete,
  networkSummary,
  savedRowsIncomplete,
  sectionRows,
} from './database-form'

const host: ConfigField = { key: 'host', label: 'Host', type: 'string', required: true }
const port: ConfigField = { key: 'port', label: 'Port', type: 'number', required: true }
const database: ConfigField = { key: 'database', label: 'Database', type: 'string', required: true }
const user: ConfigField = { key: 'user', label: 'User', type: 'string', required: true }
const password: ConfigField = { key: 'password', label: 'Password', type: 'secret', required: true }
const changes: ConfigField = {
  key: 'changes',
  label: 'How changes are read',
  type: 'choice',
  choices: [
    { value: 'query', label: 'By query' },
    { value: 'replication', label: 'By logical replication' },
  ],
}
const tables: ConfigField = { key: 'tables', label: 'Tables', type: 'tables', required: true }
const cursors: ConfigField = { key: 'cursors', label: 'Cursor columns', type: 'cursors' }

const keys = (fields: ConfigField[]) => fields.map((field) => field.key)

describe("a database connector's form", () => {
  const fields = [
    host,
    port,
    database,
    user,
    password,
    ...TUNNEL_FIELDS,
    ...TLS_FIELDS,
    tables,
    cursors,
    changes,
  ]

  test('puts the address and the sign-in first, the tunnel and TLS together, and how changes are read with the tables', () => {
    const sections = databaseSections(fields)
    expect(sections && keys(sections.connection)).toEqual(['host', 'port', 'database', 'user', 'password'])
    expect(sections && keys(sections.network)).toEqual(keys([...TUNNEL_FIELDS, ...TLS_FIELDS]))
    expect(sections && keys(sections.reading)).toEqual(['changes'])
    expect(sections && keys(sections.tables)).toEqual(['tables'])
  })

  test("is laid out as any connector's when it has no tables to pick or no tunnel or TLS settings", () => {
    expect(databaseSections([host, port, ...TLS_FIELDS])).toBeNull()
    expect(databaseSections([host, port, tables])).toBeNull()
  })

  test('sets a port beside the host before it, and the other fields three to a row', () => {
    expect(connectionRows([host, port, database, user, password]).map(keys)).toEqual([
      ['host', 'port'],
      ['database', 'user', 'password'],
    ])
    expect(connectionRows([database, user, password, host]).map(keys)).toEqual([
      ['database', 'user', 'password'],
      ['host'],
    ])
  })
})

describe('the tunnel and TLS settings, folded', () => {
  const connect = TUNNEL_FIELDS[0]
  const tls = TLS_FIELDS[0]
  const chosenOf = (values: Record<string, string>) => (field: ConfigField) =>
    field.choices?.find((choice) => choice.value === (values[field.key] ?? field.choices?.[0]?.value))

  test('say how the database is reached and how the connection is encrypted', () => {
    const fields = [...TUNNEL_FIELDS, ...TLS_FIELDS]
    expect(networkSummary(fields, chosenOf({}))).toBe('Connect directly · TLS verified')
    expect(
      networkSummary(fields, chosenOf({ [connect?.key ?? '']: 'ssh-tunnel', [tls?.key ?? '']: 'off' })),
    ).toBe('Connect through an SSH tunnel · TLS off')
  })

  test('stay open while a setting they need is empty', () => {
    const bastion = TUNNEL_FIELDS.filter((field) => field.key === 'sshHost' || field.key === 'sshUser')
    expect(networkIncomplete(bastion, () => '')).toBe(true)
    expect(networkIncomplete(bastion, () => 'bastion.example.com')).toBe(false)
    expect(networkIncomplete(TLS_FIELDS, () => '')).toBe(false)
  })
})

describe("a saved source's address, folded", () => {
  test('names the host, port, database and user, and leaves the password out', () => {
    expect(
      addressSummary([
        { field: host, summary: 'db.example.com' },
        { field: port, summary: '5432' },
        { field: database, summary: 'shop' },
        { field: user, summary: null },
        { field: password, summary: 'Saved' },
      ]),
    ).toBe('db.example.com · 5432 · shop')
  })
})

describe("a database source's settings", () => {
  const fields = [host, port, database, user, password, ...TUNNEL_FIELDS, ...TLS_FIELDS, tables, changes]
  const sections = databaseSections(fields)

  test('split their rows into the address, the tunnel and TLS, and how changes are read', () => {
    const rows = [host, port, password, ...TLS_FIELDS, changes].map((field) => ({ field }))
    const split = sections && sectionRows(rows, sections)
    expect(split && keys(split.address.map(({ field }) => field))).toEqual(['host', 'port', 'password'])
    expect(split && keys(split.network.map(({ field }) => field))).toEqual(keys(TLS_FIELDS))
    expect(split && keys(split.reading.map(({ field }) => field))).toEqual(['changes'])
  })

  test('edit only the address fields that are open, and offer Change for the rest while a missing password is asked for', () => {
    const group = [
      { field: host, summary: 'db.example.com' },
      { field: password, summary: null },
    ]
    expect(groupEditing(group, new Set(['password']))).toEqual({
      editing: [password],
      closed: [host],
      cancellable: false,
    })
    expect(groupEditing(group, new Set(['host', 'password'])).cancellable).toBe(false)
    const saved = [{ field: host, summary: 'db.example.com' }]
    expect(groupEditing(saved, new Set(['host']))).toEqual({ editing: [host], closed: [], cancellable: true })
  })
})

test("a saved source's network settings stay open only while a required one is neither saved nor typed", () => {
  const sshPassword: ConfigField = {
    key: 'sshPassword',
    label: 'Bastion password',
    type: 'secret',
    required: true,
  }
  const caFile: ConfigField = { key: 'caFile', label: 'CA file', type: 'path' }
  expect(savedRowsIncomplete([{ field: sshPassword, summary: 'Saved' }], () => '')).toBe(false)
  expect(savedRowsIncomplete([{ field: caFile, summary: null }], () => '')).toBe(false)
  expect(savedRowsIncomplete([{ field: sshPassword, summary: null }], () => '')).toBe(true)
  expect(savedRowsIncomplete([{ field: sshPassword, summary: null }], () => 'typed')).toBe(false)
})
