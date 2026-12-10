import type { ColumnType, ConnectorContext, JsonType, SchemaEvolution } from '../connector.ts'
import { maskSecretName } from '../landed-names.ts'
import { SchemaEvolver } from './schema-evolve.ts'

export const SCHEMA_DRIFT_RULES = ['keep', 'drop', 'fail', 'evolve'] as const
export type SchemaDriftRule = (typeof SCHEMA_DRIFT_RULES)[number]

export const DEFAULT_SCHEMA_DRIFT: SchemaDriftRule = 'drop'

export const EXTRA_COLUMN = 'extra'

const MAX_TRACED = 100

interface SchemaDriftOptions {
  stream: string
  rule: SchemaDriftRule
  known: ReadonlySet<string>
  declaredColumns?: Iterable<string>
  evolvedColumns?: Record<string, ColumnType>
  evolvedColumnSources?: Record<string, string>
  cursorField?: string
  ctx: Pick<ConnectorContext, 'log' | 'trace' | 'secrets'>
}

function jsonType(value: unknown): JsonType {
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'boolean') return 'boolean'
  return typeof value === 'object' ? 'object' : 'string'
}

export class SchemaDrift {
  private readonly unknown = new Set<string>()
  private readonly seenRawUnknown = new Set<string>()
  private readonly drifted = new Set<string>()
  private readonly evolver: SchemaEvolver | null

  constructor(private readonly options: SchemaDriftOptions) {
    this.evolver =
      options.rule === 'evolve'
        ? new SchemaEvolver({
            stream: options.stream,
            declaredColumns: options.declaredColumns ?? [],
            ...(options.evolvedColumns ? { evolvedColumns: options.evolvedColumns } : {}),
            ...(options.evolvedColumnSources ? { evolvedColumnSources: options.evolvedColumnSources } : {}),
            ...(options.cursorField !== undefined ? { cursorField: options.cursorField } : {}),
            secrets: options.ctx.secrets,
            log: (message) => options.ctx.log(message),
          })
        : null
  }

  get evolves() {
    return this.evolver !== null
  }

  evolveFields(fields: Record<string, unknown>, target: Record<string, unknown>) {
    this.evolver?.evolve(fields, target)
  }

  takeSchema(): SchemaEvolution | null {
    return this.evolver?.takePending() ?? null
  }

  unknownFields(raw: unknown, label: string) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const record = raw as Record<string, unknown>
    if (this.options.rule === 'drop') {
      this.traceDroppedUnknown(record)
      return {}
    }
    const fields = this.collectUnknown(record)
    if (this.options.rule === 'fail') this.failOnUnknown(fields, label)
    return fields
  }

  private traceDroppedUnknown(record: Record<string, unknown>) {
    if (this.unknown.size >= MAX_TRACED) return
    for (const field in record) {
      if (Object.hasOwn(record, field) && !this.options.known.has(field)) this.traceUnknown(field)
    }
  }

  private collectUnknown(record: Record<string, unknown>) {
    const fields: Record<string, unknown> = {}
    for (const field in record) {
      if (!Object.hasOwn(record, field) || this.options.known.has(field)) continue
      this.traceUnknown(field)
      assignUnknownField(fields, field, record[field])
    }
    return fields
  }

  private failOnUnknown(fields: Record<string, unknown>, label: string) {
    const names = Object.keys(fields)
    if (names.length === 0) return
    const one = names.length === 1
    const shown = names.map((name) => maskSecretName(name, this.options.ctx.secrets))
    throw new Error(
      `${label}: the API sent ${one ? 'a field' : 'fields'} the schema doesn't list: ${shown.join(', ')}. ` +
        `schemaDrift is "fail", so the stream stops here; add ${one ? 'it' : 'them'} to the schema, or set ` +
        'schemaDrift to keep or drop.',
    )
  }

  driftedValue(column: string, type: ColumnType, value: unknown, label: string) {
    const sent = jsonType(value)
    if (!this.drifted.has(column) && this.drifted.size < MAX_TRACED) {
      this.drifted.add(column)
      this.options.ctx.log(
        `streams.${this.options.stream}: couldn't convert ${JSON.stringify(value).slice(0, 60)} in column "${column}" to ${type}`,
      )
      this.options.ctx.trace?.({
        type: 'type_drift',
        stream: this.options.stream,
        column,
        columnType: type,
        sent,
      })
    }
    if (this.options.rule !== 'fail') return
    throw new Error(
      `${label}: column "${column}" got a ${sent} that doesn't convert to ${type}. schemaDrift is "fail", so the ` +
        "stream stops here; correct the column's type in the schema, or set schemaDrift to keep or drop.",
    )
  }

  extraColumn(misfits: Record<string, unknown>) {
    if (this.options.rule !== 'keep') return {}
    return { [EXTRA_COLUMN]: Object.keys(misfits).length > 0 ? misfits : null }
  }

  private traceUnknown(field: string) {
    if (this.unknown.size >= MAX_TRACED || this.seenRawUnknown.has(field)) return
    this.seenRawUnknown.add(field)
    const shown = maskSecretName(field, this.options.ctx.secrets)
    if (this.unknown.has(shown)) return
    this.unknown.add(shown)
    this.options.ctx.trace?.({ type: 'unknown_field', stream: this.options.stream, field: shown })
  }
}

function assignUnknownField(fields: Record<string, unknown>, field: string, value: unknown) {
  if (field === '__proto__') {
    Object.defineProperty(fields, field, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  } else {
    fields[field] = value
  }
}
