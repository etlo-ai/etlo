import { WAREHOUSE_CATALOGS } from '../../db/revisions.ts'
import { extractTablesFromAst, type AstTableReference, type SqlAstStatement } from '../../db/sql-ast.ts'
import { lookupCatalogTable, type CatalogIndex, type CatalogTableInfo, type SqlLintWarning } from './ast.ts'

function isSingularPluralPair(a: string, b: string): boolean {
  if (a === b) return false
  if (`${a}s` === b || `${b}s` === a) return true
  if (`${a}es` === b || `${b}es` === a) return true
  return (
    (a.endsWith('y') && `${a.slice(0, -1)}ies` === b) || (b.endsWith('y') && `${b.slice(0, -1)}ies` === a)
  )
}

function nextEditRow(
  prev: readonly number[],
  aChar: string | undefined,
  b: string,
  rowIndex: number,
  overflow: number,
): { row: number[]; minVal: number } {
  const row: number[] = [rowIndex]
  let minVal = rowIndex
  for (let j = 1; j <= b.length; j += 1) {
    const cost = aChar === b[j - 1] ? 0 : 1
    const cell = Math.min(
      (prev[j] ?? overflow) + 1,
      (row[j - 1] ?? overflow) + 1,
      (prev[j - 1] ?? overflow) + cost,
    )
    row[j] = cell
    if (cell < minVal) minVal = cell
  }
  return { row, minVal }
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  const overflow = maxDist + 1
  if (Math.abs(a.length - b.length) > maxDist) return overflow
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i += 1) {
    const step = nextEditRow(prev, a[i - 1], b, i, overflow)
    if (step.minVal > maxDist) return overflow
    prev = step.row
  }
  return prev[b.length] ?? overflow
}

function nameMatchScore(missingName: string, candidateName: string): number {
  if (isSingularPluralPair(missingName, candidateName)) return 0
  const dist = levenshteinBounded(missingName, candidateName, 2)
  if (dist === 1) return 1
  if (dist === 2 && Math.min(missingName.length, candidateName.length) >= 4) return 2
  return 99
}

function splitSchemaTable(fullName: string): { schema: string; table: string } {
  const dot = fullName.indexOf('.')
  return dot < 0
    ? { schema: '', table: fullName }
    : { schema: fullName.slice(0, dot), table: fullName.slice(dot + 1) }
}

function findCloseCatalogTable(
  catalog: CatalogIndex,
  ref: AstTableReference,
): { schemaExists: boolean; match: CatalogTableInfo | null } {
  let schemaExists = ref.schema === ''
  let bestScore = 99
  let best: CatalogTableInfo | null = null
  for (const info of catalog.byFullName.values()) {
    const parts = splitSchemaTable(info.table)
    if (ref.schema !== '' && parts.schema !== ref.schema) continue
    schemaExists = true
    const score = nameMatchScore(ref.table, parts.table)
    if (score < bestScore || (score === bestScore && best !== null && info.displayName < best.displayName)) {
      bestScore = score
      best = info
    }
  }
  return { schemaExists, match: bestScore <= 2 ? best : null }
}

function missingTableWarning(
  ref: AstTableReference,
  fullName: string,
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning {
  const { schemaExists, match } = findCloseCatalogTable(catalog, ref)
  if (match !== null) {
    return {
      code: 'missing-table-reference',
      where,
      message: `Table "${fullName}" does not exist in the warehouse catalog.`,
      fix: `Did you mean "${match.displayName}"? Update the table reference or check list_tables for available tables.`,
    }
  }
  if (!schemaExists && ref.schema !== '') {
    return {
      code: 'missing-table-reference',
      where,
      message: `Table "${fullName}" references missing schema "${ref.schema}" not found in the warehouse catalog.`,
      fix: `Sync or create the source for schema "${ref.schema}", or update the query to reference an existing table from list_tables.`,
    }
  }
  return {
    code: 'missing-table-reference',
    where,
    message: `Table "${fullName}" does not exist in the warehouse catalog.`,
    fix: `Check list_tables for available tables${ref.schema !== '' ? ` in schema "${ref.schema}"` : ''} and update the reference.`,
  }
}

export function checkMissingTableReference(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  where: string,
): SqlLintWarning[] {
  if (catalog.byFullName.size === 0) return []
  const seen = new Set<string>()
  for (const ref of extractTablesFromAst(statements).references) {
    if (ref.catalog !== '' && !WAREHOUSE_CATALOGS.has(ref.catalog)) continue
    if (ref.schema === '' && catalog.byBareName.has(ref.table)) continue
    const fullName = ref.schema !== '' ? `${ref.schema}.${ref.table}` : ref.table
    if (seen.has(fullName)) continue
    seen.add(fullName)
    if (lookupCatalogTable(catalog, fullName) !== null) continue
    return [missingTableWarning(ref, fullName, catalog, where)]
  }
  return []
}
