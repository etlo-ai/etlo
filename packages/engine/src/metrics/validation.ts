import { errorMessage } from '@etlo/connector-sdk'
import { ident, wrapSqlExpr } from '../db/sql.ts'
import { extractTablesFromAst, type SqlAstExpression, type SqlAstQueryNode } from '../db/sql-ast.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { maskTextSafe, type MaskSecrets } from '../shared/masking.ts'
import type { DerivedMetricDef, SingleModelMetricDef } from '../shared/metrics.ts'
import type { ModelDimensions, ModelFile } from '../shared/model-checks.ts'
import type { ColumnKind } from '../shared/types.ts'

const MASK_FALLBACK = 'Metric SQL is invalid (details hidden because workspace secrets could not be read)'
const TEMPLATE_DELIMITERS = /\[\[|\]\]|\{\{|\}\}/
const TEMPLATE_DELIMITER_PROBLEM =
  'Metric expressions cannot contain dashboard template delimiters ("[[", "]]", "{{", "}}").'

const FORBIDDEN_FUNCTIONS = new Set([
  'query',
  'query_table',
  'json_execute_serialized_sql',
  'current_setting',
  'getenv',
  'getvariable',
  'nextval',
  'currval',
  'setseed',
  'version',
  'glob',
  'copy',
  'attach',
  'install',
  'load',
  'parquet_scan',
  'parquet_metadata',
  'parquet_schema',
  'iceberg_scan',
  'delta_scan',
  'st_read',
  'sniff_csv',
  'txid_current',
])

const FORBIDDEN_PREFIXES = [
  'read_',
  'write_',
  'duckdb_',
  'pragma_',
  'pg_',
  'sqlite_',
  'postgres_',
  'mysql_',
  'http_',
  's3_',
  'azure_',
  'gcs_',
]

export type MetricValidationResult = { ok: true } | { ok: false; problem: string }

export interface ModelColumn {
  name: string
  type: string
  kind: ColumnKind
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isForbiddenFunction(name: string): boolean {
  return FORBIDDEN_FUNCTIONS.has(name) || FORBIDDEN_PREFIXES.some((prefix) => name.startsWith(prefix))
}

function checkFunctionNode(expr: SqlAstExpression, field: 'sql' | 'rows'): string | null {
  const fnName = (expr.function_name ?? '').toLowerCase()
  const schema = (expr.schema ?? '').toLowerCase()
  const catalog = (expr.catalog ?? '').toLowerCase()
  if (catalog !== '' || schema !== '') {
    return `Metric ${field} refuses qualified function ${[catalog, schema, fnName].filter(Boolean).join('.')}()`
  }
  if (isForbiddenFunction(fnName)) {
    return `Metric ${field} refuses forbidden function ${fnName}()`
  }
  return null
}

function walkChildren(items: readonly unknown[], field: 'sql' | 'rows', parentFn: string): string | null {
  for (const item of items) {
    const problem = walkExpression(item, field, parentFn)
    if (problem !== null) return problem
  }
  return null
}

function walkExpression(value: unknown, field: 'sql' | 'rows', parentFn: string): string | null {
  if (Array.isArray(value)) return walkChildren(value, field, parentFn)
  if (!isRecord(value)) return null
  const cls = typeof value.class === 'string' ? value.class : ''
  const problem = checkExpressionClass(value as SqlAstExpression, cls, field, parentFn)
  if (problem !== null) return problem
  const nextFn = cls === 'FUNCTION' ? String(value.function_name ?? '').toLowerCase() : ''
  return walkChildren(Object.values(value), field, nextFn)
}

function checkExpressionClass(
  expr: SqlAstExpression,
  cls: string,
  field: 'sql' | 'rows',
  parentFn: string,
): string | null {
  switch (cls) {
    case 'SUBQUERY':
      return `Metric ${field} cannot contain subqueries`
    case 'WINDOW':
      return `Metric ${field} cannot contain window functions`
    case 'PARAMETER':
    case 'POSITIONAL_REFERENCE':
      return `Metric ${field} cannot contain query parameters`
    case 'STAR':
      if (field === 'sql' && parentFn === 'count') return null
      return `Metric ${field} cannot use * outside count(*)`
    case 'FUNCTION':
      return checkFunctionNode(expr, field)
    default:
      return null
  }
}

function nonEmpty(list: readonly unknown[] | undefined): boolean {
  return list !== undefined && list.length > 0
}

function hasDisallowedClauses(node: SqlAstQueryNode, expectWhere: boolean): boolean {
  const forbidden = [
    nonEmpty(node.cte_map?.map),
    nonEmpty(node.group_expressions),
    nonEmpty(node.modifiers),
    node.having != null,
    node.qualify != null,
  ]
  const hasWhere = node.where_clause !== null && node.where_clause !== undefined
  return forbidden.some(Boolean) || hasWhere !== expectWhere
}

function matchesBackingModel(node: SqlAstQueryNode, model: string): boolean {
  const from = node.from_table
  if (!from || from.type !== 'BASE_TABLE') return false
  return (
    (from.catalog_name ?? '') === '' &&
    (from.schema_name ?? '').toLowerCase() === 'models' &&
    (from.table_name ?? '').toLowerCase() === model.toLowerCase()
  )
}

const ETLO_GUARD = '__etlo_guard'

function isGuardColumn(expr: SqlAstExpression | undefined): boolean {
  return (
    expr?.class === 'COLUMN_REF' &&
    (expr.relation_name ?? '') === '' &&
    expr.column_names?.length === 1 &&
    expr.column_names[0] === ETLO_GUARD
  )
}

function unwrapOperatorCast(expr: SqlAstExpression | undefined): SqlAstExpression | null {
  if (expr?.class !== 'CAST' || expr.type !== 'OPERATOR_CAST') return null
  return expr.child ?? null
}

function rowsRootExpression(node: SqlAstQueryNode): SqlAstExpression | null {
  if (node.select_list?.length !== 1) return null
  const where = node.where_clause
  if (where?.type !== 'CONJUNCTION_AND' || where.children?.length !== 2) return null
  const [left, right] = where.children
  return isGuardColumn(right) ? unwrapOperatorCast(left) : null
}

function sqlRootExpression(node: SqlAstQueryNode): SqlAstExpression | null {
  const list = node.select_list
  if (list?.length !== 2) return null
  const [root, guard] = list
  if (root?.alias !== '__metric_value' || guard?.alias !== ETLO_GUARD) return null
  return root
}

function rootExpressionOf(node: SqlAstQueryNode, field: 'sql' | 'rows'): SqlAstExpression | null {
  return field === 'rows' ? rowsRootExpression(node) : sqlRootExpression(node)
}

function isValidStandaloneShape(node: SqlAstQueryNode | undefined, field: 'sql' | 'rows'): boolean {
  if (node?.type !== 'SELECT_NODE') return false
  if (hasDisallowedClauses(node, field === 'rows') || node.select_list?.length !== 1) return false
  if (field === 'rows') return node.where_clause != null
  return (node.select_list[0]?.alias ?? '') === ''
}

function hasExtraAstTables(statements: Parameters<typeof extractTablesFromAst>[0]): boolean {
  const extracted = extractTablesFromAst(statements)
  return (
    extracted.tableFunctions.length > 0 || extracted.shows.length > 0 || extracted.references.length !== 1
  )
}

function validateAstShape(
  node: SqlAstQueryNode | undefined,
  model: string,
  field: 'sql' | 'rows',
): { root: SqlAstExpression } | { problem: string } {
  if (!node || node.type !== 'SELECT_NODE') {
    return { problem: `Metric ${field} must be a single SQL expression` }
  }
  if (hasDisallowedClauses(node, field === 'rows') || !matchesBackingModel(node, model)) {
    return {
      problem: `Metric ${field} must be a single expression over models.${model} without extra clauses or tables`,
    }
  }
  const root = rootExpressionOf(node, field)
  if (!root) return { problem: `Metric ${field} must be a single SQL expression` }
  return { root }
}

async function parseStandaloneExpression(
  db: Warehouse,
  expr: string,
  from: string,
  field: 'sql' | 'rows',
  label: string,
): Promise<string | null> {
  const standalone =
    field === 'rows' ? `select 1 from ${from} where ${expr}\n` : `select ${expr}\n from ${from}`
  const parsed = await db.parseSqlAst(standalone)
  if (parsed.kind === 'error') {
    return `${label} must be a single valid DuckDB SQL expression: ${parsed.message}`
  }
  if (parsed.statements.length !== 1 || !isValidStandaloneShape(parsed.statements[0]?.node, field)) {
    return `${label} must be a single SQL expression with balanced parentheses`
  }
  return null
}

async function inspectWrappedExpression(
  db: Warehouse,
  expr: string,
  model: string,
  field: 'sql' | 'rows',
): Promise<string | null> {
  if (TEMPLATE_DELIMITERS.test(expr)) return TEMPLATE_DELIMITER_PROBLEM
  const from = `models.${ident(model)}`
  const standaloneProblem = await parseStandaloneExpression(db, expr, from, field, `Metric ${field}`)
  if (standaloneProblem !== null) return standaloneProblem

  const wrappedSql =
    field === 'rows'
      ? `select 1 from ${from} where ${wrapSqlExpr(expr)}::boolean AND ${ETLO_GUARD}`
      : `select ${wrapSqlExpr(expr)} as __metric_value, 1 as ${ETLO_GUARD} from ${from}`
  const parsed = await db.parseSqlAst(wrappedSql)
  if (parsed.kind === 'error') {
    return `Metric ${field} must be a single valid DuckDB SQL expression: ${parsed.message}`
  }
  if (parsed.statements.length !== 1) {
    return `Metric ${field} must be a single SQL expression without extra statements`
  }
  const shaped = validateAstShape(parsed.statements[0]?.node, model, field)
  if ('problem' in shaped) return shaped.problem
  const exprProblem = walkExpression(shaped.root, field, '')
  if (exprProblem !== null) return exprProblem
  return hasExtraAstTables(parsed.statements)
    ? `Metric ${field} cannot reference extra tables or table functions`
    : null
}

function modelDimensionsOf(modelFile: ModelFile): ModelDimensions {
  return modelFile.sidecar.kind === 'valid' ? (modelFile.sidecar.dimensions ?? {}) : {}
}

function modelTimeColumnOf(modelFile: ModelFile): string | undefined {
  return modelFile.sidecar.kind === 'valid' ? modelFile.sidecar.timeColumn : undefined
}

function validateMetricMetadata(
  metric: SingleModelMetricDef,
  modelFile: ModelFile,
  columns: readonly ModelColumn[],
): string | null {
  if (metric.dimensions !== undefined) {
    const declared = modelDimensionsOf(modelFile)
    const available = Object.keys(declared).sort()
    const missing = metric.dimensions.filter((key) => !Object.hasOwn(declared, key))
    if (missing.length > 0) {
      const list = available.length > 0 ? available.join(', ') : 'none'
      return `Unknown dimension(s) ${missing.join(', ')} on model "${metric.model}". Declared dimensions: ${list}.`
    }
  }
  const effectiveTimeColumn = metric.timeColumn ?? modelTimeColumnOf(modelFile)
  if (metric.timeMode === 'latest' && effectiveTimeColumn === undefined) {
    return `Metric "${metric.id}" uses timeMode "latest", which requires a timeColumn on the metric or on model "${metric.model}".`
  }
  if (metric.timeColumn !== undefined) {
    return validateTimeColumn(metric.model, metric.timeColumn, columns)
  }
  return null
}

function validateTimeColumn(model: string, column: string, columns: readonly ModelColumn[]): string | null {
  const match = columns.find((col) => col.name.toLowerCase() === column.toLowerCase())
  if (!match) {
    const names = columns.map((col) => col.name).join(', ') || 'none'
    return `Invalid timeColumn "${column}": models.${model} has no column named "${column}" (columns: ${names}).`
  }
  if (match.kind !== 'date' && match.kind !== 'timestamp') {
    return `Invalid timeColumn "${column}": column "${match.name}" has type ${match.type}, which is not DATE or TIMESTAMP.`
  }
  return null
}

async function dryRunMetric(
  db: Warehouse,
  metric: SingleModelMetricDef,
  mask: MaskSecrets,
): Promise<string | null> {
  const table = `models.${ident(metric.model)}`
  const rowsCheck =
    metric.rows !== undefined
      ? db.select(`select 1 from ${table} where ${wrapSqlExpr(metric.rows)} limit 0`, 0).then(
          () => null,
          (caught) =>
            maskTextSafe(`Invalid metric rows predicate: ${errorMessage(caught)}`, mask, MASK_FALLBACK),
        )
      : Promise.resolve(null)
  const sqlCheck = db
    .select(`select ${wrapSqlExpr(metric.sql)} as __metric_value from ${table} where false`, 2)
    .then(
      (probe) =>
        probe.rows.length === 1
          ? null
          : 'Invalid metric sql: expression must be an aggregate expression (for example, sum(amount) or count(*)), not a row-level expression or constant.',
      (caught) => maskTextSafe(`Invalid metric sql: ${errorMessage(caught)}`, mask, MASK_FALLBACK),
    )
  const [rowsProblem, sqlProblem] = await Promise.all([rowsCheck, sqlCheck])
  return rowsProblem ?? sqlProblem
}

export async function validateSingleModelMetric(
  db: Warehouse,
  metric: SingleModelMetricDef,
  modelFile: ModelFile,
  mask: MaskSecrets,
  prefetchedColumns?: readonly ModelColumn[],
): Promise<MetricValidationResult> {
  const table = `models.${ident(metric.model)}`
  const [sqlProblem, rowsProblem] = await Promise.all([
    inspectWrappedExpression(db, metric.sql, metric.model, 'sql'),
    metric.rows !== undefined
      ? inspectWrappedExpression(db, metric.rows, metric.model, 'rows')
      : Promise.resolve(null),
  ])
  const astProblem = sqlProblem ?? rowsProblem
  if (astProblem !== null) return { ok: false, problem: await maskTextSafe(astProblem, mask, MASK_FALLBACK) }

  let columns: readonly ModelColumn[]
  if (prefetchedColumns !== undefined) {
    columns = prefetchedColumns
  } else {
    try {
      ;({ columns } = await db.select(`select * from ${table} limit 0`, 0))
    } catch (caught) {
      const raw = `Backing model "${metric.model}" is not built or readable: ${errorMessage(caught)}`
      return { ok: false, problem: await maskTextSafe(raw, mask, MASK_FALLBACK) }
    }
  }

  const metaProblem = validateMetricMetadata(metric, modelFile, columns)
  if (metaProblem !== null) return { ok: false, problem: metaProblem }

  const dryRunProblem = await dryRunMetric(db, metric, mask)
  if (dryRunProblem !== null) return { ok: false, problem: dryRunProblem }

  return { ok: true }
}

const DERIVED_INPUTS_TABLE = '__inputs'

interface DerivedWalkContext {
  allowedAliases: ReadonlySet<string>
  declaredList: string
  referencedAliases: Set<string>
}

function checkDerivedColumnRef(expr: SqlAstExpression, ctx: DerivedWalkContext): string | null {
  const names = expr.column_names ?? []
  if (names.length !== 1 || (expr.relation_name ?? '') !== '') {
    return `Derived metric sql must reference declared input aliases directly without table qualifiers. Declared inputs: ${ctx.declaredList}.`
  }
  const raw = names[0] ?? ''
  if (!ctx.allowedAliases.has(raw.toLowerCase())) {
    return `Unknown input alias "${raw}" in derived metric sql. Declared inputs: ${ctx.declaredList}.`
  }
  ctx.referencedAliases.add(raw.toLowerCase())
  return null
}

function checkDerivedExprClass(expr: SqlAstExpression, cls: string, ctx: DerivedWalkContext): string | null {
  switch (cls) {
    case 'SUBQUERY':
      return 'Derived metric sql cannot contain subqueries'
    case 'WINDOW':
      return 'Derived metric sql cannot contain window functions'
    case 'PARAMETER':
    case 'POSITIONAL_REFERENCE':
      return 'Derived metric sql cannot contain query parameters'
    case 'STAR':
      return 'Derived metric sql cannot use *'
    case 'FUNCTION':
      if ((expr.function_name ?? '').toLowerCase() === 'count_star') {
        return 'Derived metric sql cannot use aggregate functions such as count(*)'
      }
      return checkFunctionNode(expr, 'sql')
    case 'COLUMN_REF':
      return checkDerivedColumnRef(expr, ctx)
    default:
      return null
  }
}

function walkDerivedExpr(value: unknown, ctx: DerivedWalkContext): string | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const problem = walkDerivedExpr(item, ctx)
      if (problem !== null) return problem
    }
    return null
  }
  if (!isRecord(value)) return null
  const cls = typeof value.class === 'string' ? value.class : ''
  const problem = checkDerivedExprClass(value as SqlAstExpression, cls, ctx)
  if (problem !== null) return problem
  for (const child of Object.values(value)) {
    const childProblem = walkDerivedExpr(child, ctx)
    if (childProblem !== null) return childProblem
  }
  return null
}

function matchesDerivedInputsTable(node: SqlAstQueryNode): boolean {
  const from = node.from_table
  if (!from || from.type !== 'BASE_TABLE') return false
  return (
    (from.catalog_name ?? '') === '' &&
    (from.schema_name ?? '') === '' &&
    (from.table_name ?? '').toLowerCase() === DERIVED_INPUTS_TABLE
  )
}

function validateDerivedAstShape(
  node: SqlAstQueryNode | undefined,
): { root: SqlAstExpression } | { problem: string } {
  if (!node || node.type !== 'SELECT_NODE') {
    return { problem: 'Derived metric sql must be a single SQL expression' }
  }
  if (hasDisallowedClauses(node, false) || !matchesDerivedInputsTable(node)) {
    return {
      problem: 'Derived metric sql must be a single scalar expression without extra clauses or tables',
    }
  }
  const root = rootExpressionOf(node, 'sql')
  if (!root) return { problem: 'Derived metric sql must be a single SQL expression' }
  return { root }
}

async function inspectDerivedExpression(db: Warehouse, metric: DerivedMetricDef): Promise<string | null> {
  if (TEMPLATE_DELIMITERS.test(metric.sql)) return TEMPLATE_DELIMITER_PROBLEM
  const standaloneProblem = await parseStandaloneExpression(
    db,
    metric.sql,
    DERIVED_INPUTS_TABLE,
    'sql',
    'Derived metric sql',
  )
  if (standaloneProblem !== null) return standaloneProblem

  const wrapped = `select ${wrapSqlExpr(metric.sql)} as __metric_value, 1 as ${ETLO_GUARD} from ${DERIVED_INPUTS_TABLE}`
  const parsed = await db.parseSqlAst(wrapped)
  if (parsed.kind === 'error') {
    return `Derived metric sql must be a single valid DuckDB SQL expression: ${parsed.message}`
  }
  if (parsed.statements.length !== 1) {
    return 'Derived metric sql must be a single SQL expression without extra statements'
  }
  const shaped = validateDerivedAstShape(parsed.statements[0]?.node)
  if ('problem' in shaped) return shaped.problem
  const aliases = Object.keys(metric.metrics).sort()
  const ctx: DerivedWalkContext = {
    allowedAliases: new Set(aliases.map((alias) => alias.toLowerCase())),
    declaredList: aliases.join(', '),
    referencedAliases: new Set(),
  }
  const exprProblem = walkDerivedExpr(shaped.root, ctx)
  if (exprProblem !== null) return exprProblem
  if (hasExtraAstTables(parsed.statements)) {
    return 'Derived metric sql cannot reference extra tables or table functions'
  }
  if (ctx.referencedAliases.size === 0) {
    return `Derived metric sql must reference at least one declared input alias (${ctx.declaredList}).`
  }
  return null
}

async function dryRunDerivedMetric(
  db: Warehouse,
  metric: DerivedMetricDef,
  mask: MaskSecrets,
): Promise<string | null> {
  const cols = Object.keys(metric.metrics)
    .sort()
    .map((alias) => `1.0::double as ${ident(alias)}`)
    .join(', ')
  const probeSql = `with ${DERIVED_INPUTS_TABLE} as (select ${cols}) select ${wrapSqlExpr(metric.sql)} as __metric_value from ${DERIVED_INPUTS_TABLE} where false`
  try {
    const probe = await db.select(probeSql, 2)
    if (probe.rows.length !== 0) {
      return 'Invalid derived metric sql: expression cannot use aggregate functions. Derived metrics combine already-aggregated input metrics with a scalar expression (for example, a / nullif(b, 0)).'
    }
  } catch (caught) {
    return maskTextSafe(`Invalid derived metric sql: ${errorMessage(caught)}`, mask, MASK_FALLBACK)
  }
  return null
}

export async function validateDerivedMetricExpression(
  db: Warehouse,
  metric: DerivedMetricDef,
  mask: MaskSecrets,
): Promise<MetricValidationResult> {
  const astProblem = await inspectDerivedExpression(db, metric)
  if (astProblem !== null) {
    return { ok: false, problem: await maskTextSafe(astProblem, mask, MASK_FALLBACK) }
  }
  const dryRunProblem = await dryRunDerivedMetric(db, metric, mask)
  if (dryRunProblem !== null) return { ok: false, problem: dryRunProblem }
  return { ok: true }
}
