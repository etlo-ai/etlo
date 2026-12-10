import { UTC, type Timezone } from '@etlo/calendar'
import { MODELS_SCHEMA } from '../shared/warehouse-names.ts'
import type { MetaDatabase } from './meta/index.ts'
import { isStagedModelKey, isStagedModelTable } from './model-staging.ts'
import type { IncrementalPublishStats, TableDelta } from './table-delta.ts'
import type { Warehouse } from './warehouse.ts'

export const fingerprintOf = (current: { rowCount: number; digest: string }) =>
  `${current.rowCount}:${current.digest}`

function applyIncrementalFingerprint(
  previous: string | undefined,
  stats: IncrementalPublishStats,
): { fingerprint: string; rowCount: number } | null {
  if (previous === undefined) return null
  const colon = previous.indexOf(':')
  const slash = colon === -1 ? -1 : previous.indexOf('/', colon + 1)
  if (colon === -1 || slash === -1) return null
  const prevRows = Number(previous.slice(0, colon))
  const prevSumText = previous.slice(colon + 1, slash)
  const shapeHash = previous.slice(slash + 1)
  if (!Number.isSafeInteger(prevRows) || !/^\d+$/.test(prevSumText) || shapeHash === '') return null
  const nextRows = prevRows - stats.oldRowCount + stats.newRowCount
  if (nextRows < 0) return null
  const nextSum = BigInt(prevSumText) - BigInt(stats.oldDigest) + BigInt(stats.newDigest)
  if (nextSum < 0n) return null
  return { fingerprint: `${nextRows}:${nextSum.toString()}/${shapeHash}`, rowCount: nextRows }
}

function schemaHashOf(fingerprint: string): string {
  const slash = fingerprint.indexOf('/')
  return slash === -1 ? fingerprint : fingerprint.slice(slash + 1)
}

interface CachedRevisionState {
  readonly version: number
  readonly revisions: Map<string, number>
  readonly rowCounts: Map<string, number>
  readonly fingerprints: Map<string, string>
  readonly changedAt: Map<string, string>
  readonly schemaByTable: Map<string, string>
  readonly schemaSignature: string
}

export class Revisions {
  private cached: CachedRevisionState | null = null

  constructor(
    private readonly db: Warehouse,
    private readonly meta: MetaDatabase,
  ) {}

  get version(): number {
    return this.meta.tables.version
  }

  private currentState(): CachedRevisionState {
    const version = this.meta.tables.version
    if (this.cached !== null && this.cached.version === version) return this.cached
    const allTables = this.meta.tables.tables()
    const revisions = new Map<string, number>()
    const rowCounts = new Map<string, number>()
    const fingerprints = new Map<string, string>()
    const changedAt = new Map<string, string>()
    const schemaByTable = new Map<string, string>()
    const schemaParts: [string, string][] = []
    for (const table of allTables) {
      changedAt.set(table.name, table.changedAt)
      if (isStagedModelKey(table.name)) continue
      revisions.set(table.name, table.revision)
      rowCounts.set(table.name.toLowerCase(), table.rowCount)
      fingerprints.set(table.name, table.fingerprint)
      const shape = schemaHashOf(table.fingerprint)
      schemaByTable.set(table.name, shape)
      schemaParts.push([table.name, shape])
    }
    schemaParts.sort(([a], [b]) => a.localeCompare(b))
    const schemaSignature = schemaParts.map(([name, shape]) => `${name}=${shape}`).join('|')
    this.cached = { version, revisions, rowCounts, fingerprints, changedAt, schemaByTable, schemaSignature }
    return this.cached
  }

  schemaSignature(): string {
    return this.currentState().schemaSignature
  }

  schemaSignatureFor(tables: readonly string[]): string {
    const { schemaByTable } = this.currentState()
    return [...tables]
      .sort()
      .map((table) => `${table}=${schemaByTable.get(table) ?? ''}`)
      .join('|')
  }

  async all(): Promise<Map<string, number>> {
    return this.currentState().revisions
  }

  async snapshot(): Promise<{
    revisions: Map<string, number>
    rowCounts: Map<string, number>
    fingerprints: Map<string, string>
  }> {
    const { revisions, rowCounts, fingerprints } = this.currentState()
    return { revisions, rowCounts, fingerprints }
  }

  async changedAt(): Promise<Map<string, string>> {
    return this.currentState().changedAt
  }

  async check(schema: string, table: string, explicitDelta?: TableDelta): Promise<boolean> {
    if (isStagedModelTable(schema, table)) {
      throw new Error(`Cannot record a revision for staged model table "${schema}.${table}"`)
    }
    const name = `${schema}.${table}`
    const pending = this.meta.tables.takePendingDelta(name)
    const delta = explicitDelta ?? pending
    const current = await this.db.fingerprint(schema, table)
    const fingerprint = fingerprintOf(current)
    const misfits =
      schema === MODELS_SCHEMA ? [] : (current.misfits ?? (await this.db.misfitsOfLiveRows(schema, table)))
    return this.meta.tables.recordTable(name, fingerprint, current.rowCount, misfits, delta)
  }

  async recordIncremental(
    schema: string,
    table: string,
    stats: IncrementalPublishStats,
    delta: TableDelta,
  ): Promise<boolean> {
    if (isStagedModelTable(schema, table)) {
      throw new Error(`Cannot record a revision for staged model table "${schema}.${table}"`)
    }
    const name = `${schema}.${table}`
    const previous = this.meta.tables.tableFingerprint(name)
    const next = applyIncrementalFingerprint(previous, stats)
    if (next === null) return this.check(schema, table, delta)
    return this.meta.tables.recordTable(name, next.fingerprint, next.rowCount, [], delta)
  }

  async countUncountedMisfits(stopping: () => boolean): Promise<void> {
    for (const name of this.meta.misfitCounts.uncounted()) {
      if (stopping()) return
      const dot = name.indexOf('.')
      const schema = name.slice(0, dot)
      const misfits =
        schema === MODELS_SCHEMA ? [] : await this.db.misfitsOfLiveRows(schema, name.slice(dot + 1))
      this.meta.misfitCounts.recordUncounted(name, misfits)
    }
  }

  async forgetDropped(schema: string): Promise<void> {
    const prefix = `${schema}.`
    const recorded = this.meta.tables
      .tables()
      .map((table) => table.name)
      .filter((name) => name.startsWith(prefix))
    const counted = this.meta.misfitCounts.tablesIn(schema)
    if (recorded.length === 0 && counted.length === 0) return
    const present = await this.db.tables({ schema, bookkeeping: true })
    const names = new Set(present.map((each) => `${each.schema}.${each.table}`))
    for (const name of recorded) if (!names.has(name)) this.meta.tables.forgetTable(name)
    for (const name of counted) if (!names.has(name)) this.meta.misfitCounts.forgetCounts(name)
  }
}

type SqlToken =
  | { kind: 'identifier'; name: string }
  | { kind: 'string'; text: string }
  | { kind: 'dot' }
  | { kind: 'open' }
  | { kind: 'close' }
  | { kind: 'other' }

const SKIPPED = /\s+|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y
const DOLLAR_QUOTED = /\$(?<tag>[A-Za-z_]\w*)?\$(?<text>[\s\S]*?)(?:\$\k<tag>\$|$)/y
const ESCAPED_STRING = /[eE]'((?:[^'\\]|\\[\s\S]|'')*)'?/y
const BARE_IDENTIFIER = /[\p{L}_][\p{L}\p{N}_$]*/uy
const QUOTED_IDENTIFIER = /"((?:[^"]|"")*)"?/y
const STRING = /'((?:[^']|'')*)'?/y

const FUNCTIONS_READING_A_STRING_AS_SQL = new Set(['query_table', 'query'])

function matchAt(pattern: RegExp, sql: string, at: number) {
  pattern.lastIndex = at
  return pattern.exec(sql)
}

function sqlTokens(sql: string): SqlToken[] {
  const tokens: SqlToken[] = []
  let at = 0
  while (at < sql.length) {
    const skipped = matchAt(SKIPPED, sql, at)
    if (skipped) {
      at += skipped[0].length
      continue
    }
    const { token, length } = tokenAt(sql, at)
    tokens.push(token)
    at += length
  }
  return tokens
}

const PUNCTUATION: Record<string, SqlToken> = {
  '.': { kind: 'dot' },
  '(': { kind: 'open' },
  ')': { kind: 'close' },
}

function stringTokenAt(sql: string, at: number): { token: SqlToken; length: number } | null {
  const dollarQuoted = matchAt(DOLLAR_QUOTED, sql, at)
  if (dollarQuoted) {
    return {
      token: { kind: 'string', text: dollarQuoted.groups?.text ?? '' },
      length: dollarQuoted[0].length,
    }
  }
  const escaped = matchAt(ESCAPED_STRING, sql, at)
  if (escaped) {
    const text = (escaped[1] ?? '').replaceAll(/\\([\s\S])/g, '$1').replaceAll("''", "'")
    return { token: { kind: 'string', text }, length: escaped[0].length }
  }
  const string = matchAt(STRING, sql, at)
  if (string) {
    return {
      token: { kind: 'string', text: (string[1] ?? '').replaceAll("''", "'") },
      length: string[0].length,
    }
  }
  return null
}

function tokenAt(sql: string, at: number): { token: SqlToken; length: number } {
  const stringToken = stringTokenAt(sql, at)
  if (stringToken) return stringToken
  const bare = matchAt(BARE_IDENTIFIER, sql, at)
  if (bare) return { token: { kind: 'identifier', name: bare[0].toLowerCase() }, length: bare[0].length }
  const quoted = matchAt(QUOTED_IDENTIFIER, sql, at)
  if (quoted) {
    const name = (quoted[1] ?? '').replaceAll('""', '"').toLowerCase()
    return { token: { kind: 'identifier', name }, length: quoted[0].length }
  }
  return { token: PUNCTUATION[sql.charAt(at)] ?? { kind: 'other' }, length: 1 }
}

const dottedQuotedName = (token: SqlToken) =>
  token.kind === 'identifier' && token.name.includes('.') ? token.name : undefined

function namedTables(tokens: SqlToken[]): string[] {
  const named: string[] = []
  const calls: (string | null)[] = []
  tokens.forEach((token, at) => {
    const before = tokens[at - 1]
    if (token.kind === 'open') calls.push(before?.kind === 'identifier' ? before.name : null)
    if (token.kind === 'close') calls.pop()
    if (FUNCTIONS_READING_A_STRING_AS_SQL.has(calls.at(-1) ?? '')) {
      const text = token.kind === 'string' ? token.text : dottedQuotedName(token)
      if (text !== undefined) named.push(...namedTables(sqlTokens(text)))
    }
    const [dot, name] = [tokens[at + 1], tokens[at + 2]]
    const qualified = token.kind === 'identifier' && before?.kind !== 'dot' && dot?.kind === 'dot'
    if (!qualified || name?.kind !== 'identifier') return
    named.push(`${token.name}.${name.name}`)
    const [nextDot, table] = [tokens[at + 3], tokens[at + 4]]
    const inWarehouse = WAREHOUSE_CATALOGS.has(token.name) && nextDot?.kind === 'dot'
    if (inWarehouse && table?.kind === 'identifier') named.push(`${name.name}.${table.name}`)
  })
  return named
}

// DuckDB: the encrypted warehouse is attached as `wh`; a plain one is a catalog named after its file, warehouse.duckdb.
export const WAREHOUSE_CATALOGS = new Set(['wh', 'warehouse'])

const MAX_REMEMBERED_TEXTS = 5000
const namesReadBy = new Map<string, ReadonlySet<string>>()

export function tokenTableNames(sql: string): ReadonlySet<string> {
  const remembered = namesReadBy.get(sql)
  if (remembered) return remembered
  const names = new Set(namedTables(sqlTokens(sql)))
  if (namesReadBy.size >= MAX_REMEMBERED_TEXTS) {
    const oldest = namesReadBy.keys().next().value
    if (oldest !== undefined) namesReadBy.delete(oldest)
  }
  namesReadBy.set(sql, names)
  return names
}

export function tableDependencies(sql: string, knownTables: Iterable<string>): string[] {
  const named = tokenTableNames(sql)
  return [...knownTables].filter((table) => named.has(table.toLowerCase())).sort()
}

export function hashKey(parts: unknown): string {
  return new Bun.CryptoHasher('sha1').update(JSON.stringify(parts)).digest('hex')
}

export const hashKeyKeepingUtcKeys = (parts: unknown[], timezone: Timezone) =>
  hashKey(timezone === UTC ? parts : [...parts, { timezone }])
