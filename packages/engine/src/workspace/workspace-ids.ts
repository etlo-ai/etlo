import { isCommunityId } from '@etlo/connector-sdk'
import { basename } from 'node:path'
import { WAREHOUSE_CATALOG } from '../db/duckdb.ts'
import { STAGED_MODEL_PREFIX } from '../shared/model-checks.ts'

// DuckDB: a schema named like a catalog (the attached warehouse, memory, system) makes every reference to its tables ambiguous.
const RESERVED_IDS = new Set([
  'models',
  'main',
  'temp',
  'information_schema',
  'pg_catalog',
  WAREHOUSE_CATALOG,
  'memory',
  'system',
])

export const ID = /^[a-z][a-z0-9_]{0,62}$/

export const isFileName = (name: string) =>
  name !== '.' && name !== '..' && basename(name) === name && !name.includes('\\')

export function validateId(id: string) {
  if (id.startsWith(STAGED_MODEL_PREFIX)) {
    throw new Error(`Invalid id "${id}": names starting with "${STAGED_MODEL_PREFIX}" are reserved`)
  }
  if (!ID.test(id) || RESERVED_IDS.has(id)) {
    throw new Error(`Invalid id "${id}": use lowercase letters, digits and underscores`)
  }
}

export function validateConnectorTestId(id: string) {
  if (isCommunityId(id)) return
  validateId(id)
}

export function unknownIdError(
  kind: 'source' | 'model' | 'dashboard' | 'metric',
  id: string,
  existing: string[],
) {
  const has =
    existing.length > 0
      ? `the project's ${kind}s are ${existing.join(', ')}`
      : `the project has no ${kind}s yet`
  return new Error(`Unknown ${kind} "${id}"; ${has}`)
}
