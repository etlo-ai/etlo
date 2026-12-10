import type { ColumnConfig, QueryResult, WidgetDef } from '../shared/types.ts'

const MAX_PAGE_SIZE = 500
const TONES = new Set(['good', 'bad', 'warning'])
const TABLE_STYLES = new Set(['heat', 'bar', 'sparkline'])
const TABLE_TOTALS = new Set(['sum', 'avg', 'min', 'max', 'count', 'none'])

function columnInResultProblem(field: string, name: string, result: QueryResult): string | null {
  if (result.columns.some((c) => c.name === name)) return null
  const got = result.columns.map((c) => c.name).join(', ')
  return `columns.${name}.${field} names a column that is not in the result (got: ${got})`
}

function numericColumnProblem(field: string, name: string, result: QueryResult): string | null {
  const column = result.columns.find((c) => c.name === name)
  if (!column) return columnInResultProblem(field, name, result)
  if (column.kind === 'number') return null
  return `columns.${name}.${field} needs a numeric column; "${name}" is a ${column.kind}`
}

export function styleProblem(widget: WidgetDef, name: string, config: ColumnConfig, result: QueryResult) {
  if (config.style === undefined) return null
  if (widget.type !== 'table') return `columns.${name}.style only applies to tables`
  if (!TABLE_STYLES.has(config.style)) {
    return `columns.${name}.style "${config.style}" must be heat, bar or sparkline`
  }
  if (config.style === 'sparkline') return columnInResultProblem('style', name, result)
  return numericColumnProblem('style', name, result)
}

export function totalProblem(widget: WidgetDef, name: string, config: ColumnConfig, result: QueryResult) {
  if (config.total === undefined) return null
  if (widget.type !== 'table') return `columns.${name}.total only applies to tables`
  if (!TABLE_TOTALS.has(config.total)) {
    return `columns.${name}.total "${config.total}" must be sum, avg, min, max, count or none`
  }
  return numericColumnProblem('total', name, result)
}

function visibleProblem(visible: string[], names: string[], got: string): string | null {
  if (visible.length === 0) {
    return 'visible is empty; list at least one column, or leave visible out to show them all'
  }
  const seen = new Set<string>()
  for (const name of visible) {
    if (!names.includes(name)) return `visible names "${name}", which is not in the result (${got})`
    if (seen.has(name)) return `visible lists "${name}" twice; name each column once`
    seen.add(name)
  }
  return null
}

function sortProblem(sort: NonNullable<WidgetDef['sort']>, names: string[], got: string): string | null {
  if (!names.includes(sort.column)) return `sort.column "${sort.column}" is not in the result (${got})`
  if (sort.direction !== 'asc' && sort.direction !== 'desc') {
    return `sort.direction "${sort.direction}" must be asc or desc`
  }
  return null
}

function pageSizeProblem(size: number | undefined): string | null {
  if (size !== undefined && (!Number.isInteger(size) || size < 1 || size > MAX_PAGE_SIZE)) {
    return `pageSize ${size} must be a whole number from 1 to ${MAX_PAGE_SIZE}: the rows on one page`
  }
  return null
}

export function tableProblem(widget: WidgetDef, result: QueryResult): string | null {
  const fields = [
    ['visible', widget.visible],
    ['sort', widget.sort],
    ['pageSize', widget.pageSize],
  ] as const
  for (const [field, value] of fields) {
    if (value !== undefined && widget.type !== 'table') return `${field} only applies to tables`
  }
  const names = result.columns.map((c) => c.name)
  const got = `got: ${names.join(', ')}`
  return (
    (widget.visible !== undefined ? visibleProblem(widget.visible, names, got) : null) ??
    (widget.sort !== undefined ? sortProblem(widget.sort, names, got) : null) ??
    pageSizeProblem(widget.pageSize)
  )
}

function ruleProblem(
  name: string,
  index: number,
  rule: NonNullable<ColumnConfig['rules']>[number],
): string | null {
  if (!TONES.has(rule.tone)) {
    return `columns.${name}.rules[${index}].tone "${rule.tone}" must be good, bad or warning`
  }
  if (rule.below === undefined && rule.above === undefined) {
    return `columns.${name}.rules[${index}] needs below, above or both: the values it colors`
  }
  if (rule.below !== undefined && rule.above !== undefined && rule.above >= rule.below) {
    return `columns.${name}.rules[${index}] colors nothing: a value can't be above ${rule.above} and below ${rule.below}; put the lower bound in above`
  }
  return null
}

export function rulesProblem(
  widget: WidgetDef,
  name: string,
  config: ColumnConfig,
  result: QueryResult,
): string | null {
  if (config.rules === undefined) return null
  if (widget.type !== 'table') return `columns.${name}.rules only applies to tables`
  const numeric = numericColumnProblem('rules', name, result)
  if (numeric) return numeric
  for (const [i, rule] of config.rules.entries()) {
    const problem = ruleProblem(name, i, rule)
    if (problem) return problem
  }
  return null
}
