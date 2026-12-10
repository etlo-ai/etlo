export type DecimalType = `DECIMAL(${number},${number})`

export type ColumnType =
  | 'VARCHAR'
  | 'DOUBLE'
  | 'BIGINT'
  | 'BOOLEAN'
  | 'TIMESTAMP'
  | 'DATE'
  | 'JSON'
  | 'UUID'
  | 'BLOB'
  | 'TIME'
  | DecimalType
