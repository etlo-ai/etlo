import { TLS_FIELDS } from '@etlo/connector-sdk/tls-settings'
import { TUNNEL_FIELDS } from '@etlo/connector-sdk/tunnel-settings'
import type { Choice } from '~/features/connectors/choice-setting'
import type { ConfigField } from '~/features/connectors/setup-progress'

export interface DatabaseSections {
  connection: ConfigField[]
  network: ConfigField[]
  reading: ConfigField[]
  tables: ConfigField[]
}

const NETWORK_KEYS = new Set([...TUNNEL_FIELDS, ...TLS_FIELDS].map((field) => field.key))

const PICKED_IN_THE_TABLES = new Set<ConfigField['type']>(['tables', 'cursors', 'snapshot-days'])

export function databaseSections(fields: ConfigField[]): DatabaseSections | null {
  const network = fields.filter((field) => NETWORK_KEYS.has(field.key))
  const tables = fields.filter((field) => field.type === 'tables')
  if (network.length === 0 || tables.length === 0) return null
  const rest = fields.filter((field) => !NETWORK_KEYS.has(field.key) && !PICKED_IN_THE_TABLES.has(field.type))
  return {
    connection: rest.filter((field) => field.type !== 'choice'),
    network,
    reading: rest.filter((field) => field.type === 'choice'),
    tables,
  }
}

const FIELDS_PER_ROW = 3

export function connectionRows(fields: ConfigField[]): ConfigField[][] {
  const rows: ConfigField[][] = []
  let rest = fields
  while (rest.length > 0) {
    const [first, second] = rest
    const size = first && second?.type === 'number' ? 2 : FIELDS_PER_ROW
    rows.push(rest.slice(0, size))
    rest = rest.slice(size)
  }
  return rows
}

const lowerFirst = (text: string) => text.charAt(0).toLowerCase() + text.slice(1)

const startsWithAcronym = (text: string) => /^[A-Z]{2}/.test(text)

export function networkSummary(fields: ConfigField[], chosen: (field: ConfigField) => Choice | undefined) {
  return fields
    .filter((field) => field.type === 'choice' && !field.shownFor)
    .flatMap((field) => {
      const choice = chosen(field)
      if (!choice) return []
      const label = startsWithAcronym(choice.label) ? choice.label : lowerFirst(choice.label)
      return [`${field.label} ${label}`]
    })
    .join(' · ')
}

export const networkIncomplete = (fields: ConfigField[], setting: (key: string) => string) =>
  fields.some((field) => field.required && field.type !== 'choice' && setting(field.key).trim() === '')

export interface SettingSummary {
  field: ConfigField
  summary: string | null
}

export const addressSummary = (rows: SettingSummary[]) =>
  rows
    .filter(({ field }) => field.type !== 'secret')
    .flatMap(({ summary }) => (summary === null ? [] : [summary]))
    .join(' · ')

export interface SectionRows<Row> {
  address: Row[]
  network: Row[]
  reading: Row[]
}

export function sectionRows<Row extends { field: ConfigField }>(
  rows: Row[],
  { connection, network, reading }: DatabaseSections,
): SectionRows<Row> {
  const within = (group: ConfigField[]) => {
    const keys = new Set(group.map((field) => field.key))
    return (row: Row) => keys.has(row.field.key)
  }
  return {
    address: rows.filter(within(connection)),
    network: rows.filter(within(network)),
    reading: rows.filter(within(reading)),
  }
}

export interface GroupEditing {
  editing: ConfigField[]
  closed: ConfigField[]
  cancellable: boolean
}

export function groupEditing(group: SettingSummary[], open: ReadonlySet<string>): GroupEditing {
  const editing = group.filter(({ field }) => open.has(field.key))
  return {
    editing: editing.map(({ field }) => field),
    closed: group.filter(({ field }) => !open.has(field.key)).map(({ field }) => field),
    cancellable: editing.length === group.length && group.every(({ summary }) => summary !== null),
  }
}

export const savedRowsIncomplete = (rows: SettingSummary[], setting: (key: string) => string) =>
  rows.some(
    ({ field, summary }) =>
      field.required && field.type !== 'choice' && summary === null && setting(field.key).trim() === '',
  )
