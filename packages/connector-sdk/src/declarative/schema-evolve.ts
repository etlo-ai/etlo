import type { ColumnType, SchemaEvolution } from '../connector.ts'
import { containsSecretName, maskSecretName } from '../landed-names.ts'
import { columnName } from '../normalize.ts'
import { timestampMicros } from '../timestamps.ts'

export const EVOLVE_EXTRA_COLUMN = '_extra'

export const MAX_EVOLVED_COLUMNS = 500

const RESERVED_COLUMNS = [
  '_sync_errors',
  '_synced_at',
  '_deleted',
  '_sync_seq',
  '_valid_from',
  '_valid_to',
  '_active',
  EVOLVE_EXTRA_COLUMN,
]

const BIGINT_MIN = -(2n ** 63n)
const BIGINT_MAX = 2n ** 63n - 1n

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

function inferNumberType(value: number): ColumnType {
  if (!Number.isFinite(value)) return 'VARCHAR'
  return Number.isSafeInteger(value) ? 'BIGINT' : 'DOUBLE'
}

function inferStringType(value: string): ColumnType {
  if (ISO_DATE.test(value) && timestampMicros(value) !== undefined) return 'DATE'
  if (ISO_DATE_TIME.test(value) && timestampMicros(value) !== undefined) return 'TIMESTAMP'
  return 'VARCHAR'
}

export function inferColumnType(value: unknown): ColumnType | null {
  if (value === null || value === undefined) return null
  switch (typeof value) {
    case 'boolean':
      return 'BOOLEAN'
    case 'number':
      return inferNumberType(value)
    case 'bigint':
      return value >= BIGINT_MIN && value <= BIGINT_MAX ? 'BIGINT' : 'VARCHAR'
    case 'string':
      return inferStringType(value)
    case 'object':
    case 'function':
    case 'symbol':
    case 'undefined':
    default:
      if (value instanceof Date) return Number.isFinite(value.getTime()) ? 'TIMESTAMP' : 'VARCHAR'
      return 'JSON'
  }
}

const isPair = (a: ColumnType, b: ColumnType, x: ColumnType, y: ColumnType) =>
  (a === x && b === y) || (a === y && b === x)

export function widenColumnType(current: ColumnType, incoming: ColumnType): ColumnType {
  if (current === incoming) return current
  if (current === 'JSON' || incoming === 'JSON') return 'JSON'
  if (isPair(current, incoming, 'BIGINT', 'DOUBLE')) return 'DOUBLE'
  if (isPair(current, incoming, 'DATE', 'TIMESTAMP')) return 'TIMESTAMP'
  return 'VARCHAR'
}

export interface SchemaEvolverOptions {
  stream: string
  declaredColumns: Iterable<string>
  evolvedColumns?: Record<string, ColumnType>
  evolvedColumnSources?: Record<string, string>
  cursorField?: string
  secrets: Record<string, string | undefined>
  log: (message: string) => void
}

export class SchemaEvolver {
  private readonly taken = new Set<string>(RESERVED_COLUMNS)
  private readonly evolved = new Map<string, ColumnType>()
  private readonly preexisting = new Set<string>()
  private readonly claimedPreexisting = new Set<string>()
  private readonly pinned = new Map<string, string>()
  private readonly fieldToColumn = new Map<string, string>()
  private readonly overflowed = new Set<string>()
  private readonly checkedSafeFields = new Set<string>()
  private readonly cursorColumn: string | undefined
  private hasExtra = false
  private capWarned = false
  private pendingAdd: Record<string, ColumnType> = {}
  private pendingWiden: Record<string, ColumnType> = {}
  private pendingSources: Record<string, string> = {}

  constructor(private readonly options: SchemaEvolverOptions) {
    for (const column of options.declaredColumns) {
      this.taken.add(column)
      this.taken.add(columnName(column))
    }
    for (const [column, type] of Object.entries(options.evolvedColumns ?? {})) {
      if (column === EVOLVE_EXTRA_COLUMN) {
        this.hasExtra = true
        continue
      }
      this.taken.add(column)
      this.evolved.set(column, type)
      this.preexisting.add(column)
    }
    this.registerColumnSources(options.evolvedColumnSources)
    this.cursorColumn = options.cursorField === undefined ? undefined : columnName(options.cursorField)
  }

  private registerColumnSources(sources: Record<string, string> | undefined) {
    if (!sources) return
    for (const [column, source] of Object.entries(sources)) {
      if (column === EVOLVE_EXTRA_COLUMN || this.fieldToColumn.has(source) || this.pinned.has(source)) {
        continue
      }
      if (this.evolved.has(column)) {
        if (this.claimedPreexisting.has(column)) continue
        this.claimedPreexisting.add(column)
        this.fieldToColumn.set(source, column)
      } else if (!this.taken.has(column)) {
        this.taken.add(column)
        this.pinned.set(source, column)
      }
    }
  }

  evolve(fields: Record<string, unknown>, target: Record<string, unknown>) {
    const overflow: [string, unknown][] = []
    for (const field in fields) {
      if (!Object.hasOwn(fields, field)) continue
      this.evolveField(field, fields[field], target, overflow)
    }
    if (overflow.length > 0) target[EVOLVE_EXTRA_COLUMN] = Object.fromEntries(overflow)
  }

  private evolveField(
    field: string,
    value: unknown,
    target: Record<string, unknown>,
    overflow: [string, unknown][],
  ) {
    if (!this.checkedSafeFields.has(field)) {
      this.refuseSecret(field)
      this.checkedSafeFields.add(field)
    }
    if (value === null || value === undefined) return
    const fastCol = this.fastColumnFor(field, value)
    if (fastCol !== null) {
      target[fastCol] = value
      return
    }
    const inferred = inferColumnType(value)
    if (inferred === null) return
    if (this.overflowed.has(field)) {
      overflow.push([field, value])
      return
    }
    const column = this.resolveColumn(field, inferred, overflow, value)
    if (column !== null) target[column] = value
  }

  private fastColumnFor(field: string, value: unknown): string | null {
    const existingColumn = this.fieldToColumn.get(field)
    if (existingColumn === undefined) return null
    const currentType = this.evolved.get(existingColumn)
    return currentType === 'JSON' || (currentType === 'VARCHAR' && typeof value !== 'object')
      ? existingColumn
      : null
  }

  takePending(): SchemaEvolution | null {
    const hasAdd = Object.keys(this.pendingAdd).length > 0
    const hasWiden = Object.keys(this.pendingWiden).length > 0
    if (!hasAdd && !hasWiden) return null
    const hasSources = Object.keys(this.pendingSources).length > 0
    const changes: SchemaEvolution = {
      ...(hasAdd ? { addColumns: this.pendingAdd } : {}),
      ...(hasWiden ? { widenColumns: this.pendingWiden } : {}),
      ...(hasSources ? { columnSources: this.pendingSources } : {}),
    }
    this.pendingAdd = {}
    this.pendingWiden = {}
    this.pendingSources = {}
    return changes
  }

  private resolveColumn(
    field: string,
    inferred: ColumnType,
    overflow: [string, unknown][],
    value: unknown,
  ): string | null {
    const existing = this.fieldToColumn.get(field)
    if (existing !== undefined) {
      this.maybeWiden(field, existing, inferred)
      return existing
    }
    const pinned = this.pinned.get(field)
    if (pinned !== undefined) {
      return this.addColumn(field, pinned, inferred, overflow, value)
    }
    const wanted = columnName(field)
    if (this.preexisting.has(wanted) && !this.claimedPreexisting.has(wanted)) {
      this.claimedPreexisting.add(wanted)
      this.fieldToColumn.set(field, wanted)
      this.maybeWiden(field, wanted, inferred)
      return wanted
    }
    if (this.evolved.size >= MAX_EVOLVED_COLUMNS) {
      this.overflowField(field, value, overflow)
      return null
    }
    return this.addColumn(field, this.take(wanted), inferred, overflow, value)
  }

  private addColumn(
    field: string,
    column: string,
    inferred: ColumnType,
    overflow: [string, unknown][],
    value: unknown,
  ): string | null {
    if (this.evolved.size >= MAX_EVOLVED_COLUMNS) {
      this.overflowField(field, value, overflow)
      return null
    }
    this.checkCursorType(field, column, inferred)
    this.fieldToColumn.set(field, column)
    this.evolved.set(column, inferred)
    this.pendingAdd[column] = inferred
    this.pendingSources[column] = field
    return column
  }

  private maybeWiden(field: string, column: string, inferred: ColumnType) {
    const current = this.evolved.get(column)
    if (current === undefined) return
    const widened = widenColumnType(current, inferred)
    if (widened === current) return
    this.checkCursorType(field, column, widened)
    this.evolved.set(column, widened)
    if (Object.hasOwn(this.pendingAdd, column)) this.pendingAdd[column] = widened
    else this.pendingWiden[column] = widened
  }

  private overflowField(field: string, value: unknown, overflow: [string, unknown][]) {
    this.overflowed.add(field)
    overflow.push([field, value])
    if (!this.hasExtra) {
      this.hasExtra = true
      this.pendingAdd[EVOLVE_EXTRA_COLUMN] = 'JSON'
    }
    if (this.capWarned) return
    this.capWarned = true
    this.options.log(
      `streams.${this.options.stream}: reached the ${MAX_EVOLVED_COLUMNS}-column limit for evolved columns; ` +
        `additional fields are stored in ${EVOLVE_EXTRA_COLUMN}.`,
    )
  }

  private take(wanted: string) {
    let name = wanted
    for (let n = 2; this.taken.has(name); n++) name = `${wanted}_${n}`
    this.taken.add(name)
    return name
  }

  private refuseSecret(field: string) {
    if (!containsSecretName(field, this.options.secrets)) return
    const shown = maskSecretName(field, this.options.secrets)
    throw new Error(
      `streams.${this.options.stream}: an evolved field name contains one of the source's secret values ` +
        `(${shown}), so the stream stopped rather than expose it in the table schema.`,
    )
  }

  private checkCursorType(field: string, column: string, type: ColumnType) {
    const cursor = this.options.cursorField
    if (cursor === undefined) return
    if (field !== cursor && column !== this.cursorColumn) return
    if (type === 'TIMESTAMP' || type === 'BIGINT') return
    throw new Error(
      `streams.${this.options.stream}: incremental.cursorField "${cursor}" evolved as ${type}, ` +
        'but a cursor must be TIMESTAMP or BIGINT; check the field values or declare cursorField in schema.properties.',
    )
  }
}
