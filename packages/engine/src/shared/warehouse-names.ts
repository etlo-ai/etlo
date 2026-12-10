export const MODELS_SCHEMA = 'models'
export const SYNC_SCHEMA = '_sync'
export const STAGE_SCHEMA = '_sync_stage'

const SYNC_SCHEMAS = new Set([SYNC_SCHEMA, STAGE_SCHEMA])

export function inSyncSchema(schema: string) {
  return SYNC_SCHEMAS.has(schema.toLowerCase().replace(/^"(.*)"$/, '$1'))
}

export function landedTableOf(table: string) {
  return table.replace(/__current$/, '')
}
