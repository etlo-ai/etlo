import type { ColumnType } from '@etlo/connector-sdk'
import type { BinaryColumnSpec, BinaryWireKind } from './copy-binary.ts'

const NATIVE_BINARY_WIRE: Readonly<Record<string, BinaryWireKind>> = {
  int2: 'int2',
  int4: 'int4',
  int8: 'int8',
  float4: 'float4',
  float8: 'float8',
  bool: 'bool',
  date: 'date',
  timestamp: 'timestamp',
  timestamptz: 'timestamptz',
  time: 'time',
  uuid: 'uuid',
  bytea: 'bytea',
  json: 'utf8',
  jsonb: 'jsonb',
  text: 'utf8',
  varchar: 'utf8',
  bpchar: 'utf8',
  name: 'utf8',
}

export interface BinarySelectableColumn {
  readonly source: string
  readonly name: string
  readonly type: ColumnType
  readonly read: 'as-text' | 'as-numeric' | 'to-json'
  readonly pgTypeName: string
}

function binaryColumnFor(
  escapeIdentifier: (name: string) => string,
  column: BinarySelectableColumn,
): { expression: string; spec: BinaryColumnSpec } {
  const ident = escapeIdentifier(column.source)
  if (column.read === 'to-json') {
    return {
      expression: `to_json(${ident})`,
      spec: { name: column.name, type: column.type, wireKind: 'utf8', rawJson: true, includeInBatch: true },
    }
  }
  if (column.read === 'as-numeric') {
    return {
      expression: `${ident}::numeric::text`,
      spec: { name: column.name, type: column.type, wireKind: 'utf8', includeInBatch: true },
    }
  }
  const native = NATIVE_BINARY_WIRE[column.pgTypeName]
  if (native !== undefined) {
    return {
      expression: ident,
      spec: {
        name: column.name,
        type: column.type,
        wireKind: native,
        ...(column.type === 'JSON' ? { rawJson: true } : {}),
        includeInBatch: true,
      },
    }
  }
  return {
    expression: `${ident}::text`,
    spec: {
      name: column.name,
      type: column.type,
      wireKind: 'utf8',
      ...(column.type === 'JSON' ? { rawJson: true } : {}),
      includeInBatch: true,
    },
  }
}

export function binarySelectionOf(
  escapeIdentifier: (name: string) => string,
  table: { schema: string; table: string; columns: readonly BinarySelectableColumn[] },
) {
  const mapped = table.columns.map((column) => binaryColumnFor(escapeIdentifier, column))
  return {
    columns: mapped.map((item) => item.expression),
    specs: mapped.map((item) => item.spec),
    from: `${escapeIdentifier(table.schema)}.${escapeIdentifier(table.table)}`,
  }
}
