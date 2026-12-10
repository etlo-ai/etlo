import {
  CONNECT_KEY,
  fieldDefault,
  fieldShown,
  isLocalHost,
  isSnapshotDays,
  throughATunnel,
  type ConfigField,
  type Connector,
  type StructuredListField,
} from '@etlo/connector-sdk'

export interface SavedSettings {
  config: Record<string, unknown>
  secrets: Record<string, boolean>
}

export interface SourceConfigOptions {
  draft?: boolean
  structuredLists?: 'skip' | 'valid'
}

const blank = (value: unknown) => value === undefined || value === null

function resolveDraftStructuredList(
  field: ConfigField,
  given: unknown,
  structuredLists: 'skip' | 'valid',
): Record<string, unknown>[] | undefined {
  if (structuredLists !== 'valid' || !Array.isArray(given)) return undefined
  const valid = draftStructuredListEntries(field, given)
  return valid.length > 0 ? valid : undefined
}

function resolveFieldValue(field: ConfigField, given: unknown, draft: boolean): unknown {
  const value = blank(given) || given === '' ? null : typedValue(field, given)
  const empty = value === null || holdsNothing(field, value)
  if (empty && field.required && !draft) throw new Error(requiredMessage(field))
  return empty ? undefined : value
}

interface ResolvedSourceConfig {
  config: Record<string, unknown>
  secrets: Record<string, string>
  fromSaved: string[]
}

const keepsSavedSecret = (field: ConfigField, typed: unknown, saved: SavedSettings) =>
  field.type === 'secret' && blank(typed) && Boolean(saved.secrets[field.key])

function applySourceField(
  field: ConfigField,
  input: Record<string, unknown>,
  saved: SavedSettings,
  options: { draft: boolean; structuredLists: 'skip' | 'valid' },
  out: ResolvedSourceConfig,
) {
  const typed = input[field.key]
  if (keepsSavedSecret(field, typed, saved)) {
    out.fromSaved.push(field.key)
    return
  }
  const given = typed ?? fallback(field, saved) ?? fieldDefault(field)
  if (options.draft && field.type === 'structured_list') {
    const valid = resolveDraftStructuredList(field, given, options.structuredLists)
    if (valid) out.config[field.key] = valid
    return
  }
  const value = resolveFieldValue(field, given, options.draft)
  if (value === undefined) return
  if (field.type === 'secret') out.secrets[field.key] = String(value)
  else out.config[field.key] = value
}

export function sourceConfig(
  fields: Connector['configFields'],
  input: Record<string, unknown>,
  saved: SavedSettings,
  { draft = false, structuredLists = 'skip' }: SourceConfigOptions = {},
) {
  const out: ResolvedSourceConfig = { config: {}, secrets: {}, fromSaved: [] }
  const chosen = choicesMade(fields, input, saved)
  const shown = fieldShown(fields, (field) => chosen[field.key] ?? '')
  for (const field of fields) {
    if (!shown(field)) continue
    applySourceField(field, input, saved, { draft, structuredLists }, out)
  }
  return out
}

type ChoiceOption = NonNullable<ConfigField['choices']>[number]

function assertLocalOnlyChoice(
  field: ConfigField,
  choice: ChoiceOption,
  choices: readonly ChoiceOption[],
  fields: Connector['configFields'],
  input: Record<string, unknown>,
  saved: SavedSettings,
) {
  if (!choice.localOnly) return
  const host = String(input[choice.localOnly.hostKey] ?? saved.config[choice.localOnly.hostKey] ?? '')
  const connect = input[CONNECT_KEY] ?? saved.config[CONNECT_KEY]
  if (isLocalHost(host) || throughATunnel({ [CONNECT_KEY]: connect })) return
  const others = choices.filter((other) => !other.localOnly).map((other) => other.label)
  const tunnels = fields.some(({ key }) => key === CONNECT_KEY)
  const where = tunnels
    ? 'a database on this computer or through an SSH tunnel'
    : 'a database on this computer'
  throw new Error(
    `${field.label} "${choice.label}" is only for ${where}, and ${host} is not: ` +
      `pick ${others.join(' or ')}`,
  )
}

function choicesMade(
  fields: Connector['configFields'],
  input: Record<string, unknown>,
  saved: SavedSettings,
) {
  const made: Record<string, string> = {}
  for (const field of fields) {
    if (field.type !== 'choice') continue
    const value = String(input[field.key] ?? fallback(field, saved) ?? fieldDefault(field) ?? '')
    const choices = field.choices ?? []
    const choice = choices.find((known) => known.value === value)
    if (!choice) {
      const values = choices.map((known) => known.value)
      throw new Error(`${field.label} has no choice "${value}": pick ${values.join(' or ')}`)
    }
    assertLocalOnlyChoice(field, choice, choices, fields, input, saved)
    made[field.key] = value
  }
  return made
}

export const tablesField = (fields: Connector['configFields']) => fields.find(({ type }) => type === 'tables')

function holdsNothing(field: ConfigField, value: unknown) {
  if (field.type === 'tables' || field.type === 'structured_list') return (value as unknown[]).length === 0
  if (field.type === 'cursors' || field.type === 'snapshot-days') {
    return Object.keys(value as Record<string, unknown>).length === 0
  }
  return false
}

function requiredMessage(field: ConfigField) {
  if (field.type === 'tables') return `Pick at least one table for the source to read, in ${field.label}`
  if (field.type === 'structured_list') {
    return `Add at least one ${field.itemLabel ?? 'entry'} in ${field.label}`
  }
  return `${field.label} is required`
}

function tableNames(field: Connector['configFields'][number], value: unknown) {
  if (!Array.isArray(value) || !value.every((name) => typeof name === 'string')) {
    throw new Error(`${field.label} holds a list of tables, each named schema.table`)
  }
  return [...new Set(value.map((name) => name.trim()).filter(Boolean))]
}

function cursorColumns(field: Connector['configFields'][number], value: unknown) {
  const entries = typeof value === 'object' && !Array.isArray(value) ? Object.entries(value ?? {}) : null
  if (!entries?.every(([, column]) => blank(column) || typeof column === 'string')) {
    throw new Error(
      `${field.label} holds a column name for each table read by a cursor, as { "schema.table": "column" }`,
    )
  }
  const named = entries.map(([table, column]) => [table.trim(), String(column ?? '').trim()])
  return Object.fromEntries(named.filter(([table, column]) => table && column))
}

function snapshotDays(field: Connector['configFields'][number], value: unknown) {
  const entries = typeof value === 'object' && !Array.isArray(value) ? Object.entries(value ?? {}) : null
  if (!entries?.every(([, days]) => blank(days) || isSnapshotDays(days))) {
    throw new Error(
      `${field.label} holds, for each table read by a cursor, how many days apart it is read in full (a whole ` +
        `number) or "off", as { "schema.table": 30 }`,
    )
  }
  return Object.fromEntries(
    entries
      .filter(([table, days]) => table.trim() && !blank(days))
      .map(([table, days]) => [table.trim(), days]),
  )
}

function emptySubValue(sub: StructuredListField, where: string) {
  if (sub.required) throw new Error(`${where}: ${sub.label} is required`)
  return undefined
}

function structuredString(sub: StructuredListField, raw: unknown, where: string) {
  if (typeof raw !== 'string') throw new Error(`${where}: ${sub.label} must be text`)
  const text = raw.trim()
  return text === '' ? emptySubValue(sub, where) : text
}

function structuredNumber(sub: StructuredListField, raw: unknown, where: string) {
  if (typeof raw === 'string' && raw.trim() === '') return emptySubValue(sub, where)
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(parsed)) throw new Error(`${where}: ${sub.label} must be a number`)
  return parsed
}

function structuredBoolean(sub: StructuredListField, raw: unknown, where: string) {
  if (typeof raw === 'boolean') return raw
  if (raw === 'true' || raw === 'false') return raw === 'true'
  throw new Error(`${where}: ${sub.label} must be true or false`)
}

function structuredListSub(sub: StructuredListField, raw: unknown, where: string) {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === 'string')) {
    throw new Error(`${where}: ${sub.label} must be a list of strings`)
  }
  const items = [...new Set(raw.map((item) => item.trim()).filter(Boolean))]
  return items.length === 0 ? emptySubValue(sub, where) : items
}

function structuredSubValue(sub: StructuredListField, raw: unknown, where: string): unknown {
  if (blank(raw)) return sub.type === 'boolean' ? (sub.default ?? false) : emptySubValue(sub, where)
  switch (sub.type) {
    case 'string':
      return structuredString(sub, raw, where)
    case 'number':
      return structuredNumber(sub, raw, where)
    case 'boolean':
      return structuredBoolean(sub, raw, where)
    case 'list':
      return structuredListSub(sub, raw, where)
  }
}

function structuredEntry(
  field: ConfigField,
  subFields: readonly StructuredListField[],
  raw: unknown,
  index: number,
): Record<string, unknown> {
  const itemLabel = field.itemLabel ?? 'entry'
  const where = `${field.label} (${itemLabel} #${index + 1})`
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${where} must be an object`)
  }
  const entry = raw as Record<string, unknown>
  const known = new Set(subFields.map((sub) => sub.key))
  const unknown = Object.keys(entry).find((key) => !known.has(key))
  if (unknown !== undefined) {
    throw new Error(`${where}: unknown field "${unknown}"; expected ${[...known].join(', ')}`)
  }
  const normalized: Record<string, unknown> = {}
  for (const sub of subFields) {
    const value = structuredSubValue(sub, entry[sub.key], where)
    if (value !== undefined) normalized[sub.key] = value
  }
  return normalized
}

function checkStructuredUniqueness(
  field: ConfigField,
  subFields: readonly StructuredListField[],
  entries: readonly Record<string, unknown>[],
) {
  const itemLabel = field.itemLabel ?? 'entry'
  for (const sub of subFields) {
    if (!sub.unique) continue
    const seen = new Map<string | number, number>()
    for (const [index, entry] of entries.entries()) {
      const value = entry[sub.key]
      if (typeof value !== 'string' && typeof value !== 'number') continue
      const identity = typeof value === 'string' ? value.toLowerCase() : value
      const first = seen.get(identity)
      if (first !== undefined) {
        throw new Error(
          `${field.label}: duplicate ${sub.label} "${value}" (${itemLabel} #${first + 1} and #${index + 1}); ` +
            `each ${itemLabel.toLowerCase()} must have a unique ${sub.label.toLowerCase()}`,
        )
      }
      seen.set(identity, index)
    }
  }
}

function draftStructuredListEntries(field: ConfigField, raw: unknown[]): Record<string, unknown>[] {
  const subFields = field.fields ?? []
  const entries: Record<string, unknown>[] = []
  for (const [index, candidate] of raw.entries()) {
    try {
      const normalized = structuredEntry(field, subFields, candidate, index)
      checkStructuredUniqueness(field, subFields, [...entries, normalized])
      entries.push(normalized)
    } catch {
      continue
    }
  }
  return entries
}

function structuredListEntries(field: ConfigField, value: unknown) {
  const itemLabel = field.itemLabel ?? 'entry'
  if (!Array.isArray(value)) {
    throw new Error(`${field.label} must be a list of ${itemLabel} entries`)
  }
  const subFields = field.fields ?? []
  const entries = value.map((raw, index) => structuredEntry(field, subFields, raw, index))
  checkStructuredUniqueness(field, subFields, entries)
  return entries
}

function typedValue(field: ConfigField, value: unknown) {
  if (field.type === 'tables') return tableNames(field, value)
  if (field.type === 'cursors') return cursorColumns(field, value)
  if (field.type === 'snapshot-days') return snapshotDays(field, value)
  if (field.type === 'structured_list') return structuredListEntries(field, value)
  if (field.type === 'number') return Number(value)
  if (field.type === 'boolean') return value === true || value === 'true'
  return value
}

export function connectorTestConfig(fields: Connector['configFields'], saved: Record<string, unknown>) {
  const config = { ...saved }
  for (const field of fields) {
    const fallback = fieldDefault(field)
    if (config[field.key] === undefined && fallback !== undefined) config[field.key] = fallback
  }
  return config
}

function fallback(field: Connector['configFields'][number], saved: SavedSettings) {
  if (['secret', 'path', 'tables', 'cursors', 'snapshot-days'].includes(field.type)) return undefined
  return saved.config[field.key]
}

export function buildNewSourceDef(
  id: string,
  connector: string,
  input: { name: string; deletes?: 'mark' | 'remove'; scheduleMinutes?: number },
  config: Record<string, unknown>,
  streams: Record<string, { enabled?: boolean; cursor?: string; fullRefresh?: boolean }> | undefined,
) {
  return {
    id,
    name: input.name,
    connector,
    config,
    deletes: input.deletes ?? ('remove' as const),
    ...(streams ? { streams } : {}),
    ...(input.scheduleMinutes ? { schedule: { everyMinutes: input.scheduleMinutes } } : {}),
  }
}
