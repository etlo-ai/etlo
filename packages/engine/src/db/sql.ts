export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`
export const qualified = (schema: string, table: string) => `${ident(schema)}.${ident(table)}`
export const tempQualified = (table: string) => `temp.main.${ident(table)}`
export const wrapSqlExpr = (expr: string) => `(${expr}\n)`

function skipCommentOrQuote(sql: string, index: number): { end: number; isCode: boolean } | null {
  const char = sql.charAt(index)
  if (char === '-' && sql[index + 1] === '-') {
    const end = sql.indexOf('\n', index)
    return { end: end === -1 ? sql.length : end, isCode: false }
  }
  if (char === '/' && sql[index + 1] === '*') {
    const end = sql.indexOf('*/', index + 2)
    return { end: end === -1 ? sql.length : end + 1, isCode: false }
  }
  if (char === "'" || char === '"') {
    const end = sql.indexOf(char, index + 1)
    return { end: end === -1 ? sql.length : end, isCode: true }
  }
  return null
}

export function stripTrailingSemicolons(sql: string): string {
  const semicolons: number[] = []
  let lastCode = -1
  for (let i = 0; i < sql.length; i++) {
    const skipped = skipCommentOrQuote(sql, i)
    if (skipped) {
      i = skipped.end
      if (skipped.isCode) lastCode = i
      continue
    }
    const char = sql.charAt(i)
    if (char === ';') semicolons.push(i)
    else if (!/\s/.test(char)) lastCode = i
  }
  const trailing = new Set(semicolons.filter((i) => i > lastCode))
  return sql
    .split('')
    .map((char, i) => (trailing.has(i) ? ' ' : char))
    .join('')
}
