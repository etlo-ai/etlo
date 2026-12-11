import type { SqlAstStatement } from '../../db/sql-ast.ts'
import { isMetricWidget, type WidgetDef } from '../../shared/types.ts'
import {
  isRecord,
  referencedCatalogTables,
  type CatalogEntry,
  type CatalogIndex,
  type SqlLintWarning,
} from './ast.ts'

const EXPLORE_ROWS_WIDGET_TYPES = new Set(['kpi', 'bar', 'line', 'area', 'pie', 'pivot', 'scatter'])
const EXPLORE_BREAKDOWN_WIDGET_TYPES = new Set(['bar', 'line', 'area', 'scatter'])
const CATEGORICAL_TYPE_RE = /^(?:VARCHAR|TEXT|STRING|CHAR|BOOLEAN|BOOL|ENUM)\b/i
const NON_BREAKDOWN_COLUMN_RE =
  /^(?:_.*|id|uuid|guid|email|url|uri|link|slug|name|full_name|first_name|last_name|account_name|customer_name|title|description|notes?|comment|message|body|address|phone|token|hash|secret|password)$|(?:_id|_uuid|_url|_uri|_email|_token|_hash|_at|_date|_time|_json|_raw)$/i

function hasSetOperationNode(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasSetOperationNode)
  if (!isRecord(value)) return false
  if (value.type === 'SET_OPERATION_NODE') return true
  return Object.values(value).some(hasSetOperationNode)
}

function unquoteColumn(raw: string): string {
  const s = raw.trim()
  return s.length >= 2 && s.startsWith('"') && s.endsWith('"')
    ? s.slice(1, -1).replaceAll('""', '"').toLowerCase()
    : s.toLowerCase()
}

function parseCategoricalColumn(rawSpec: string): string | null {
  const trimmed = rawSpec.trim()
  const split = trimmed.indexOf(' ')
  if (split < 1) return null
  const name = unquoteColumn(trimmed.slice(0, split))
  const rawType = trimmed.slice(split + 1).trim()
  if (name === '' || !CATEGORICAL_TYPE_RE.test(rawType) || NON_BREAKDOWN_COLUMN_RE.test(name)) return null
  return name
}

function breakdownCandidates(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  catalogEntries: readonly CatalogEntry[],
  widget: WidgetDef,
): string[] {
  const excluded = new Set<string>()
  if (typeof widget.x === 'string') excluded.add(widget.x.toLowerCase())
  if (typeof widget.y === 'string') excluded.add(widget.y.toLowerCase())
  const entryByTable = new Map(catalogEntries.map((entry) => [entry.table.toLowerCase(), entry]))
  const found = new Set<string>()
  for (const table of referencedCatalogTables(statements, catalog)) {
    const entry = entryByTable.get(table.table)
    if (!entry) continue
    for (const spec of entry.columns) {
      const col = parseCategoricalColumn(spec)
      if (col !== null && !excluded.has(col)) found.add(col)
    }
  }
  return [...found]
}

function isEligibleForBreakdowns(widget: WidgetDef): boolean {
  if (!EXPLORE_BREAKDOWN_WIDGET_TYPES.has(widget.type)) return false
  if (Array.isArray(widget.y) && widget.y.length > 1) return false
  return !Array.isArray(widget.breakdowns) || widget.breakdowns.length === 0
}

function hasNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function missingBreakdownWarning(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  catalogEntries: readonly CatalogEntry[],
  widget: WidgetDef,
  where: string,
): SqlLintWarning[] {
  if (!isEligibleForBreakdowns(widget)) return []
  const candidates = breakdownCandidates(statements, catalog, catalogEntries, widget)
  const minCandidates = hasNonEmptyText(widget.series) ? 2 : 1
  if (candidates.length < minCandidates) return []
  const sample = candidates.slice(0, 4).join(', ')
  return [
    {
      code: 'missing-explore-breakdowns',
      where,
      message: `SQL chart "${widget.id}" has rows but omits breakdowns, so Explore cannot slice it by ${sample}.`,
      fix: `Add breakdowns (e.g. ${sample}) with {{breakdown}} as split and series: "split" in sql (set breakdown: "<col>" to split by default, or omit breakdown to keep the dashboard chart single-series while unlocking Explore breakdowns).`,
    },
  ]
}

export function checkWidgetExplore(
  statements: readonly SqlAstStatement[],
  catalog: CatalogIndex,
  catalogEntries: readonly CatalogEntry[],
  widget: WidgetDef,
  where: string,
): SqlLintWarning[] {
  if (isMetricWidget(widget) || !EXPLORE_ROWS_WIDGET_TYPES.has(widget.type)) return []
  if (!hasNonEmptyText(widget.sql) || hasSetOperationNode(statements)) return []
  if (!hasNonEmptyText(widget.rows)) {
    return [
      {
        code: 'missing-explore-rows',
        where,
        message: `SQL widget "${widget.id}" omits rows, so Explore drill-down and breakdowns are unavailable.`,
        fix: 'Split into rows (ungrouped SELECT with filters and key/dimension columns) + sql reading from rows (and previous_rows/year_ago_rows for comparison KPIs), and add breakdowns: [{ column }] with {{breakdown}} where users can slice by another dimension (or use a governed metric/metrics widget).',
      },
    ]
  }
  return missingBreakdownWarning(statements, catalog, catalogEntries, widget, where)
}
