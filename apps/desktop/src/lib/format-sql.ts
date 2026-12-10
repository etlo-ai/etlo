import { duckdb, formatDialect } from 'sql-formatter'

export function formatSql(sql: string) {
  try {
    const formatted = formatDialect(sql, {
      dialect: duckdb,
      keywordCase: 'lower',
      dataTypeCase: 'lower',
      functionCase: 'lower',
      // sql-formatter: a parenthesized expression longer than this, 50 by default, is laid out one item per line.
      expressionWidth: 80,
    })
    return formatted.replace(/filter\(\s*where\s+([^()\n]+?)\s*\)/g, 'filter (where $1)')
  } catch {
    return sql
  }
}

const PLACEHOLDER = /\{\{[^{}]*\}\}/g
const MARK = (i: number) => `__etlo_${i}__`
const MARKED = /__etlo_(\d+)__/g

export function formatWidgetSql(sql: string) {
  const held: string[] = []
  const hold = (text: string) => MARK(held.push(text) - 1)
  const marked = sql
    .replace(PLACEHOLDER, hold)
    .replaceAll('[[', ` ${hold('[[')} `)
    .replaceAll(']]', ` ${hold(']]')} `)
  const laidOut = formatSql(marked)
  if (laidOut === marked) return sql
  const formatted = laidOut
    .replace(MARKED, (_, i: string) => held[Number(i)] ?? '')
    .replace(/\[\[\s+/g, '[[')
    .replace(/\s+\]\]/g, ']]')
    .replace(/^([ \t]*)(\S.*?) (\[\[.*)$/gm, '$1$2\n$1$3')
    .replace(/[ \t]+$/gm, '')
  const essence = (text: string) => text.replace(/\s+/g, '').toLowerCase()
  return essence(formatted) === essence(sql) ? formatted : sql
}
