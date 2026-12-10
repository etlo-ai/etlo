import type { Day } from '@etlo/calendar'
import { extractTablesFromAst } from '../db/sql-ast.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { DASHBOARD_QUERY_CONCURRENCY, mapBounded } from '../shared/concurrency.ts'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import {
  compileResolvedRows,
  compileWidgetCut,
  effectiveWidget,
  widgetRowSource,
  widgetStandaloneSql,
  widgetStaticProblem,
  type ResolvedWidget,
} from './compile/index.ts'
import type { CompiledQuery } from './filters.ts'
import {
  checkRowsTargets,
  compileNarrowings,
  probeFirstPoint,
  type RowsTargetCheck,
} from './rows-behind/index.ts'
import { MAX_WIDGET_ROWS } from './widgets.ts'

async function assertRowsSingleSelect(db: Warehouse, sql: string): Promise<string | null> {
  try {
    await db.assertSelect(sql)
    return null
  } catch (error) {
    return `rows must be one SELECT: ${(error as Error).message}`
  }
}

async function sqlReadsRows(db: Warehouse, resolved: ResolvedWidget, today: Day): Promise<boolean> {
  const standalone = widgetStandaloneSql(resolved, today)
  if (standalone === null) return false
  const parsed = await db.parseSqlAst(standalone)
  if (parsed.kind === 'error') return false
  const extracted = extractTablesFromAst(parsed.statements)
  return extracted.references.some(
    (reference) => reference.catalog === '' && reference.schema === '' && reference.table === 'rows',
  )
}

export async function preCheckDeclarations(
  db: Warehouse,
  resolved: ResolvedWidget,
  today: Day,
): Promise<{ error: string } | { error: null; rows: QueryResult['columns'] | null }> {
  const staticProblem = widgetStaticProblem(resolved)
  if (staticProblem) return { error: staticProblem }
  const compiled = compileResolvedRows(resolved, {}, today, 0)
  if (compiled === null) return { error: null, rows: null }
  const [singleSelectProblem, readsRows] = await Promise.all([
    assertRowsSingleSelect(db, compiled.sql),
    sqlReadsRows(db, resolved, today),
  ])
  if (singleSelectProblem) return { error: singleSelectProblem }
  if (!readsRows) {
    return {
      error: 'rows is declared, but sql does not read from rows; select from rows or remove rows',
    }
  }
  const { rowsColumns } = await compileNarrowings({
    db,
    resolved,
    values: {},
    today,
    narrowings: undefined,
  })
  return { error: null, rows: rowsColumns }
}

function formatMissingColumn(check: Extract<RowsTargetCheck, { kind: 'missing-column' }>): string {
  const available = check.available.join(', ')
  switch (check.role) {
    case 'grain':
      return `Grain column "${check.column}" from {{grain: ${check.sourceRef}}} is not in rows (rows selects: ${available}); select "${check.column}" in rows`
    case 'x':
      return `Grouping column "${check.column}" (x) is not in rows (rows selects: ${available}); select "${check.column}" in rows`
    case 'series':
      return `Grouping column "${check.column}" (series) is not in rows (rows selects: ${available}); select "${check.column}" in rows`
    case 'breakdown':
      return `Breakdown column "${check.column}" is not in rows (rows selects: ${available}); select "${check.column}" in rows or remove it from breakdowns`
  }
}

function formatTargetCheck(check: RowsTargetCheck): string | null {
  switch (check.kind) {
    case 'ok':
      return null
    case 'missing-x-declaration':
      return 'rows is declared, but the widget names no x, so a point has no rows behind it; set x to the column the chart groups by'
    case 'missing-column':
      return formatMissingColumn(check)
  }
}

function rowsColumnsProblem(
  resolved: ResolvedWidget,
  widget: WidgetDef,
  query: CompiledQuery,
  columns: QueryResult['columns'],
): string | null {
  const byLower = new Set(columns.map((column) => column.name.toLowerCase()))
  const available = columns.map((column) => column.name)
  for (const entry of widget.breakdowns ?? []) {
    if (!byLower.has(entry.column.toLowerCase())) {
      return formatMissingColumn({
        kind: 'missing-column',
        role: 'breakdown',
        column: entry.column,
        sourceRef: entry.column,
        available,
      })
    }
  }
  return formatTargetCheck(checkRowsTargets(resolved, query, columns))
}

async function checkFirstPointNarrows(
  db: Warehouse,
  resolved: ResolvedWidget,
  query: CompiledQuery,
  rowsColumns: QueryResult['columns'],
  result: QueryResult,
  today: Day,
): Promise<string | null> {
  const probe = await probeFirstPoint(db, resolved, query, result, today, rowsColumns)
  switch (probe.kind) {
    case 'skipped':
    case 'matched':
      return null
    case 'no-rows':
      return `The first non-zero point (${probe.pointLabel}) matches no rows in "rows"; group by columns selected as-is in "rows" rather than transforming them in sql`
    case 'failed':
      return `The first non-zero point (${probe.pointLabel}) could not be narrowed back to "rows": ${probe.message}`
  }
}

function breakdownColumnsProblem(widget: WidgetDef, result: QueryResult): string | null {
  const names = result.columns.map((column) => column.name)
  const ys = widget.y === undefined ? [] : Array.isArray(widget.y) ? widget.y : [widget.y]
  for (const column of [widget.x, widget.series, widget.size, widget.label, ...ys]) {
    if (column && !names.includes(column)) {
      return `Column "${column}" is not in the result (got: ${names.join(', ')})`
    }
  }
  return null
}

async function checkAllBreakdowns(
  db: Warehouse,
  resolved: ResolvedWidget,
  rowsColumns: QueryResult['columns'] | null,
  today: Day,
): Promise<string | null> {
  const widget = effectiveWidget(resolved)
  const entries = (widget.breakdowns ?? []).filter((entry) => entry.column !== widget.breakdown)
  if (entries.length === 0) return null
  const outcomes = await mapBounded(entries, DASHBOARD_QUERY_CONCURRENCY, async (entry) => {
    try {
      const compiled = compileWidgetCut(resolved, {}, today, { breakdown: entry.column })
      const selected = await db.select(compiled.sql, MAX_WIDGET_ROWS, compiled.params)
      const colProblem = breakdownColumnsProblem(widget, selected)
      if (colProblem) return `With breakdown "${entry.column}": ${colProblem}`
      if (rowsColumns !== null) {
        const narrowProblem = await checkFirstPointNarrows(
          db,
          resolved,
          compiled,
          rowsColumns,
          selected,
          today,
        )
        if (narrowProblem) return `With breakdown "${entry.column}": ${narrowProblem}`
      }
      return null
    } catch (error) {
      return `With breakdown "${entry.column}": ${(error as Error).message}`
    }
  })
  return outcomes.find((problem) => problem !== null) ?? null
}

export async function postCheckDeclarations(
  db: Warehouse,
  resolved: ResolvedWidget,
  withDefaults: CompiledQuery,
  selected: QueryResult,
  rowsColumns: QueryResult['columns'] | null,
  today: Day,
): Promise<string | null> {
  if (widgetRowSource(resolved).kind === 'metric') return null
  const widget = effectiveWidget(resolved)
  if (rowsColumns !== null) {
    const colProblem = rowsColumnsProblem(resolved, widget, withDefaults, rowsColumns)
    if (colProblem) return colProblem
    const pointProblem = await checkFirstPointNarrows(
      db,
      resolved,
      withDefaults,
      rowsColumns,
      selected,
      today,
    )
    if (pointProblem) return pointProblem
  }
  return checkAllBreakdowns(db, resolved, rowsColumns, today)
}
