import { hashKey } from '../../db/revisions.ts'
import type { SqlAstExpression, SqlAstParser } from '../../db/sql-ast.ts'
import type { SingleModelMetricDef } from '../../shared/metrics.ts'
import type { RollupAggKind, RollupMetricBinding, RollupRowCountCol, RollupStateCol } from './types.ts'

type RawAstNode = SqlAstExpression & {
  query_location?: number
  query_location_length?: number
  distinct?: boolean
  export_state?: boolean
  filter?: RawAstNode | null
  order_bys?: { orders?: unknown[] }
  case_checks?: { when_expr?: RawAstNode; then_expr?: RawAstNode }[]
  else_expr?: RawAstNode | null
  rhs?: RawAstNode | null
}

interface DecomposedAggLeaf {
  readonly startByte: number
  readonly endByte: number
  readonly fn: 'sum' | 'count_star' | 'count' | 'min' | 'max' | 'avg'
  readonly argSql: string | null
  readonly filterSql: string | null
}

export interface DecomposedMetric {
  readonly metricId: string
  readonly metricHash: string
  readonly rowsSql: string | null
  readonly wrappedSql: string
  readonly leaves: readonly DecomposedAggLeaf[]
  readonly readColumns: readonly string[]
}

const SUPPORTED_AGGS = new Set(['sum', 'count_star', 'count', 'min', 'max', 'avg'])
const TEMPORAL_AVG_TYPE_RE = /^(?:DATE|TIME|TIMESTAMP|INTERVAL)/i

const SAFE_SCALAR_FUNCTIONS = new Set([
  '+',
  '-',
  '*',
  '/',
  '//',
  '%',
  'abs',
  'round',
  'floor',
  'ceil',
  'ceiling',
  'coalesce',
  'nullif',
  'greatest',
  'least',
  'ifnull',
  'power',
  'pow',
  'sqrt',
  'ln',
  'log',
  'log10',
  'sign',
])

const VOLATILE_FUNCTIONS = new Set([
  'now',
  'current_date',
  'current_time',
  'current_timestamp',
  'today',
  'get_current_time',
  'get_current_timestamp',
  'transaction_timestamp',
  'statement_timestamp',
  'clock_timestamp',
  'random',
  'setseed',
  'uuid',
  'gen_random_uuid',
  'local_time',
  'local_day_start',
  'local_week_start',
])

const ALLOWED_OUTER_CLASSES = new Set([
  'CONSTANT',
  'CAST',
  'CASE',
  'COMPARISON',
  'CONJUNCTION',
  'OPERATOR',
  'BETWEEN',
  'FUNCTION',
])

const FORBIDDEN_INNER_CLASSES = new Set(['SUBQUERY', 'WINDOW', 'LAMBDA'])
const SINGLE_CHILD_KEYS = ['child', 'expr', 'left', 'right', 'lhs', 'rhs', 'else_expr'] as const

export function metricDefinitionHash(metric: SingleModelMetricDef): string {
  return hashKey([metric.sql, metric.rows ?? null, metric.timeColumn ?? null, metric.timeMode ?? 'period'])
}

function byteSlice(buf: Buffer, node: RawAstNode): string | null {
  const start = node.query_location
  const len = node.query_location_length
  if (typeof start !== 'number' || typeof len !== 'number' || start < 0 || len <= 0) return null
  if (start + len > buf.length) return null
  return buf
    .subarray(start, start + len)
    .toString('utf8')
    .trim()
}

function pushCaseChildren(node: RawAstNode, out: RawAstNode[]): void {
  for (const branch of node.case_checks ?? []) {
    if (branch.when_expr) out.push(branch.when_expr)
    if (branch.then_expr) out.push(branch.then_expr)
  }
}

function childNodesOf(node: RawAstNode): RawAstNode[] {
  const out: RawAstNode[] = []
  for (const key of SINGLE_CHILD_KEYS) {
    const child = node[key]
    if (child) out.push(child as RawAstNode)
  }
  for (const item of node.children ?? []) out.push(item as RawAstNode)
  pushCaseChildren(node, out)
  for (const arg of node.arguments ?? []) out.push(arg.expression as RawAstNode)
  return out
}

function isForbiddenInnerFunction(node: RawAstNode): boolean {
  const fn = (node.function_name ?? '').toLowerCase()
  return VOLATILE_FUNCTIONS.has(fn) || SUPPORTED_AGGS.has(fn) || Boolean(node.filter || node.distinct)
}

function validateInnerExpr(node: RawAstNode, readColumns: Set<string>): boolean {
  if (FORBIDDEN_INNER_CLASSES.has(node.class)) return false
  if (node.class === 'COLUMN_REF') {
    const first = node.column_names?.[0]
    const last = node.column_names?.at(-1)
    if (first) readColumns.add(first.toLowerCase())
    if (last) readColumns.add(last.toLowerCase())
    return true
  }
  if (node.class === 'FUNCTION' && isForbiddenInnerFunction(node)) return false
  return childNodesOf(node).every((child) => validateInnerExpr(child, readColumns))
}

function skipQuoted(sql: string, start: number): number {
  const quote = sql[start]
  for (let i = start + 1; i < sql.length; i++) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i++
      else return i
    }
  }
  return sql.length
}

function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx; i < sql.length; i++) {
    const ch = sql[i]
    if (ch === "'" || ch === '"') {
      i = skipQuoted(sql, i)
      continue
    }
    if (ch === '(') {
      depth++
    } else if (ch === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function extractCallParts(callSql: string): { argSql: string; filterSql: string | null } | null {
  const open = callSql.indexOf('(')
  if (open < 0) return null
  const close = findMatchingParen(callSql, open)
  if (close < 0) return null
  const argSql = callSql.slice(open + 1, close).trim()
  const rest = callSql.slice(close + 1).trim()
  if (rest === '') return { argSql, filterSql: null }
  if (!/^filter\s*\(/i.test(rest)) return null
  const fOpen = rest.indexOf('(')
  const fClose = findMatchingParen(rest, fOpen)
  if (fClose < 0) return null
  const inner = rest.slice(fOpen + 1, fClose).trim()
  const filterSql = inner.replace(/^where\s+/i, '').trim()
  return filterSql === '' ? null : { argSql, filterSql }
}

function hasTemporalColumn(
  cols: ReadonlySet<string>,
  columnTypes: ReadonlyMap<string, string> | undefined,
): boolean {
  if (!columnTypes) return false
  for (const col of cols) {
    const type = columnTypes.get(col)
    if (type && TEMPORAL_AVG_TYPE_RE.test(type.trim())) return true
  }
  return false
}

function extractSingleArgExpr(node: RawAstNode): RawAstNode | null {
  const args = node.arguments ?? []
  if (args.length !== 1) return null
  return (args[0]?.expression as RawAstNode | undefined) ?? null
}

function extractAggArg(
  fn: string,
  node: RawAstNode,
  parsedArgSql: string,
  readColumns: Set<string>,
  columnTypes: ReadonlyMap<string, string> | undefined,
): { ok: true; argSql: string | null } | { ok: false } {
  if (fn === 'count_star') {
    return (node.arguments ?? []).length === 0 ? { ok: true, argSql: null } : { ok: false }
  }
  const first = extractSingleArgExpr(node)
  const argColumns = new Set<string>()
  if (!first || parsedArgSql === '' || !validateInnerExpr(first, argColumns)) return { ok: false }
  if (fn === 'avg' && hasTemporalColumn(argColumns, columnTypes)) return { ok: false }
  for (const col of argColumns) readColumns.add(col)
  return { ok: true, argSql: parsedArgSql }
}

function extractAggFilter(
  node: RawAstNode,
  parsedFilterSql: string | null,
  readColumns: Set<string>,
): { ok: true; filterSql: string | null } | { ok: false } {
  if (!node.filter) return { ok: true, filterSql: null }
  if (!validateInnerExpr(node.filter, readColumns) || parsedFilterSql === null) return { ok: false }
  return { ok: true, filterSql: parsedFilterSql }
}

function isValidAggHeader(node: RawAstNode, fn: string): boolean {
  if (!SUPPORTED_AGGS.has(fn) || node.distinct || node.export_state) return false
  return (node.order_bys?.orders?.length ?? 0) === 0
}

function extractAggLeaf(
  node: RawAstNode,
  buf: Buffer,
  readColumns: Set<string>,
  columnTypes: ReadonlyMap<string, string> | undefined,
): DecomposedAggLeaf | null {
  const fn = (node.function_name ?? '').toLowerCase()
  const start = node.query_location
  const len = node.query_location_length
  if (!isValidAggHeader(node, fn) || typeof start !== 'number' || typeof len !== 'number' || len <= 0) {
    return null
  }
  const callSql = byteSlice(buf, node)
  const parts = callSql ? extractCallParts(callSql) : null
  if (!parts) return null
  const arg = extractAggArg(fn, node, parts.argSql, readColumns, columnTypes)
  if (!arg.ok) return null
  const filter = extractAggFilter(node, parts.filterSql, readColumns)
  if (!filter.ok) return null
  return {
    startByte: start,
    endByte: start + len,
    fn: fn as DecomposedAggLeaf['fn'],
    argSql: arg.argSql,
    filterSql: filter.filterSql,
  }
}

function collectOuterExpr(
  node: RawAstNode,
  buf: Buffer,
  leaves: DecomposedAggLeaf[],
  readColumns: Set<string>,
  columnTypes: ReadonlyMap<string, string> | undefined,
): boolean {
  if (!ALLOWED_OUTER_CLASSES.has(node.class)) return false
  if (node.class === 'FUNCTION') {
    const fn = (node.function_name ?? '').toLowerCase()
    if (SUPPORTED_AGGS.has(fn)) {
      const leaf = extractAggLeaf(node, buf, readColumns, columnTypes)
      if (!leaf) return false
      leaves.push(leaf)
      return true
    }
    if (VOLATILE_FUNCTIONS.has(fn) || !SAFE_SCALAR_FUNCTIONS.has(fn)) return false
    if (node.filter || node.distinct) return false
  }
  return childNodesOf(node).every((child) => collectOuterExpr(child, buf, leaves, readColumns, columnTypes))
}

class RollupDecomposeError extends Error {}

async function validateRowsPredicate(
  parser: SqlAstParser,
  rowsSql: string,
  readColumns: Set<string>,
): Promise<boolean> {
  const parsed = await parser.parseSqlAst(`select 1 from __t where (${rowsSql})`)
  if (parsed.kind !== 'parsed') throw new RollupDecomposeError('Failed to parse metric rows predicate')
  if (parsed.statements.length !== 1) return false
  const where = parsed.statements[0]?.node.where_clause as RawAstNode | null | undefined
  return Boolean(where && validateInnerExpr(where, readColumns))
}

async function parseSingleSelectExpr(parser: SqlAstParser, sql: string): Promise<RawAstNode | null> {
  const parsed = await parser.parseSqlAst(sql)
  if (parsed.kind !== 'parsed') throw new RollupDecomposeError('Failed to parse metric SQL')
  if (parsed.statements.length !== 1) return null
  return (parsed.statements[0]?.node.select_list?.[0] as RawAstNode | undefined) ?? null
}

export async function decomposeMetric(
  parser: SqlAstParser,
  metric: SingleModelMetricDef,
  columnTypes?: ReadonlyMap<string, string>,
): Promise<DecomposedMetric | null> {
  if ((metric.timeMode ?? 'period') === 'latest') return null
  const wrappedSql = `select (${metric.sql}) from __t`
  const expr = await parseSingleSelectExpr(parser, wrappedSql)
  if (!expr) return null

  const leaves: DecomposedAggLeaf[] = []
  const readColumns = new Set<string>()
  if (
    !collectOuterExpr(expr, Buffer.from(wrappedSql, 'utf8'), leaves, readColumns, columnTypes) ||
    leaves.length === 0
  ) {
    return null
  }
  const rowsSql = metric.rows !== undefined ? metric.rows.trim() : null
  if (rowsSql !== null && !(await validateRowsPredicate(parser, rowsSql, readColumns))) return null

  return {
    metricId: metric.id,
    metricHash: metricDefinitionHash(metric),
    rowsSql,
    wrappedSql,
    leaves,
    readColumns: [...readColumns].sort(),
  }
}

function combineFilters(rowsSql: string | null, leafFilterSql: string | null): string | null {
  if (rowsSql !== null && leafFilterSql !== null) return `(${rowsSql}) and (${leafFilterSql})`
  return rowsSql ?? leafFilterSql
}

function buildStateExpr(kind: RollupAggKind, argSql: string | null, filterSql: string | null): string {
  const base = kind === 'count_star' ? 'count(*)' : `${kind}(${argSql})`
  return filterSql !== null ? `${base} filter (where ${filterSql})` : base
}

function reaggExprFor(kind: RollupAggKind, col: string): string {
  switch (kind) {
    case 'sum':
      return `sum(${col})`
    case 'count_star':
    case 'count':
      return `cast(coalesce(sum(${col}), 0) as bigint)`
    case 'min':
      return `min(${col})`
    case 'max':
      return `max(${col})`
  }
}

class StateRegistry {
  readonly stateCols: RollupStateCol[] = []
  readonly rowCountCols: RollupRowCountCol[] = []
  private readonly stateIndex = new Map<string, string>()
  private readonly rowCountIndex = new Map<string, string>()

  ensureRowCount(predicateSql: string | null): string | null {
    if (predicateSql === null) return null
    const existing = this.rowCountIndex.get(predicateSql)
    if (existing !== undefined) return existing
    const col = `__rc_${this.rowCountCols.length}`
    this.rowCountIndex.set(predicateSql, col)
    this.rowCountCols.push({
      col,
      predicateSql,
      buildSql: `count(*) filter (where ${predicateSql}) as ${col}`,
    })
    return col
  }

  ensureState(kind: RollupAggKind, argSql: string | null, filterSql: string | null): string {
    const key = `${kind}\0${argSql ?? ''}\0${filterSql ?? ''}`
    const existing = this.stateIndex.get(key)
    if (existing !== undefined) return existing
    const col = `__a_${this.stateCols.length}`
    this.stateIndex.set(key, col)
    this.stateCols.push({
      col,
      kind,
      argSql,
      filterSql,
      buildSql: `${buildStateExpr(kind, argSql, filterSql)} as ${col}`,
    })
    return col
  }
}

function spliceReaggregateSql(
  metric: DecomposedMetric,
  replacements: readonly { startByte: number; endByte: number; sql: string }[],
): string {
  const prefixBytes = Buffer.byteLength('select (', 'utf8')
  const suffixBytes = Buffer.byteLength(') from __t', 'utf8')
  let current = Buffer.from(metric.wrappedSql, 'utf8')
  for (const rep of [...replacements].sort((a, b) => b.startByte - a.startByte)) {
    current = Buffer.concat([
      current.subarray(0, rep.startByte),
      Buffer.from(rep.sql, 'utf8'),
      current.subarray(rep.endByte),
    ])
  }
  return current
    .subarray(prefixBytes, current.length - suffixBytes)
    .toString('utf8')
    .trim()
}

export function compileRollupBindings(metrics: readonly DecomposedMetric[]): {
  stateCols: RollupStateCol[]
  rowCountCols: RollupRowCountCol[]
  bindings: RollupMetricBinding[]
  readColumns: string[]
} {
  const registry = new StateRegistry()
  const bindings: RollupMetricBinding[] = []
  const readCols = new Set<string>()

  for (const metric of metrics) {
    for (const col of metric.readColumns) readCols.add(col)
    const rowCountCol = registry.ensureRowCount(metric.rowsSql)
    const replacements = metric.leaves.map((leaf) => {
      const filterSql = combineFilters(metric.rowsSql, leaf.filterSql)
      if (leaf.fn === 'avg') {
        const sumCol = registry.ensureState('sum', leaf.argSql, filterSql)
        const cntCol = registry.ensureState('count', leaf.argSql, filterSql)
        return {
          startByte: leaf.startByte,
          endByte: leaf.endByte,
          sql: `(cast(sum(${sumCol}) as double) / nullif(cast(sum(${cntCol}) as double), 0))`,
        }
      }
      const stateCol = registry.ensureState(leaf.fn, leaf.argSql, filterSql)
      return { startByte: leaf.startByte, endByte: leaf.endByte, sql: reaggExprFor(leaf.fn, stateCol) }
    })
    bindings.push({
      metricId: metric.metricId,
      metricHash: metric.metricHash,
      rowCountCol,
      reaggregateSql: spliceReaggregateSql(metric, replacements),
    })
  }

  return {
    stateCols: registry.stateCols,
    rowCountCols: registry.rowCountCols,
    bindings,
    readColumns: [...readCols].sort(),
  }
}
