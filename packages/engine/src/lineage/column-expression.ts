function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
}

function advanceQuote(sql: string, index: number, quote: string): { index: number; quote: string | null } {
  if (sql[index] !== quote) return { index, quote }
  if (sql[index + 1] === quote) return { index: index + 1, quote }
  return { index, quote: null }
}

function isWordBoundary(ch: string | undefined): boolean {
  return ch === undefined || !/[a-zA-Z0-9_$]/.test(ch)
}

function keywordAt(lower: string, index: number, word: string): boolean {
  if (lower.slice(index, index + word.length) !== word) return false
  return isWordBoundary(lower[index - 1]) && isWordBoundary(lower[index + word.length])
}

interface ScanCursor {
  index: number
  depth: number
  quote: string | null
}

function isOpener(ch: string): boolean {
  return ch === '(' || ch === '[' || ch === '{'
}

function isCloser(ch: string): boolean {
  return ch === ')' || ch === ']' || ch === '}'
}

function stepCursor(sql: string, cursor: ScanCursor): boolean {
  const ch = sql.charAt(cursor.index)
  if (cursor.quote) {
    const next = advanceQuote(sql, cursor.index, cursor.quote)
    cursor.index = next.index
    cursor.quote = next.quote
    return false
  }
  if (ch === "'" || ch === '"') {
    cursor.quote = ch
    return false
  }
  if (isOpener(ch)) {
    cursor.depth++
    return false
  }
  if (isCloser(ch)) {
    cursor.depth = Math.max(0, cursor.depth - 1)
    return false
  }
  return cursor.depth === 0
}

function normalizeUnquotedWhitespace(sql: string): string {
  const cursor: ScanCursor = { index: 0, depth: 0, quote: null }
  let out = ''
  let pendingSpace = false

  for (; cursor.index < sql.length; cursor.index++) {
    const start = cursor.index
    const ch = sql.charAt(start)
    if (cursor.quote) {
      const next = advanceQuote(sql, start, cursor.quote)
      out += sql.slice(start, next.index + 1)
      cursor.index = next.index
      cursor.quote = next.quote
      continue
    }
    if (ch === "'" || ch === '"') {
      if (pendingSpace && out.length > 0) out += ' '
      pendingSpace = false
      cursor.quote = ch
      out += ch
      continue
    }
    if (/\s/.test(ch)) {
      pendingSpace = true
      continue
    }
    if (pendingSpace && out.length > 0) out += ' '
    pendingSpace = false
    out += ch
  }

  return out.trim()
}

function topLevelSelectClause(sql: string): string | null {
  const clean = stripSqlComments(sql)
  const lower = clean.toLowerCase()
  const cursor: ScanCursor = { index: 0, depth: 0, quote: null }
  let selectStart = -1
  let fromStart = -1

  for (; cursor.index < clean.length; cursor.index++) {
    if (!stepCursor(clean, cursor)) continue
    if (selectStart === -1 && keywordAt(lower, cursor.index, 'select')) {
      selectStart = cursor.index + 6
    } else if (selectStart !== -1 && keywordAt(lower, cursor.index, 'from')) {
      fromStart = cursor.index
      break
    }
  }

  if (selectStart === -1) return null
  const raw = fromStart === -1 ? clean.slice(selectStart) : clean.slice(selectStart, fromStart)
  return raw.replace(/^\s*distinct\s+/i, '').trim()
}

function splitTopLevelItems(clause: string): string[] {
  const items: string[] = []
  const cursor: ScanCursor = { index: 0, depth: 0, quote: null }
  let start = 0

  for (; cursor.index < clause.length; cursor.index++) {
    if (!stepCursor(clause, cursor)) continue
    if (clause[cursor.index] === ',') {
      items.push(clause.slice(start, cursor.index).trim())
      start = cursor.index + 1
    }
  }

  const tail = clause.slice(start).trim()
  if (tail) items.push(tail)
  return items
}

function outputNameOf(item: string): string | null {
  const asMatch = /\bas\s+("([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s*$/i.exec(item)
  if (asMatch) return asMatch[2] ?? asMatch[3] ?? null
  const identMatch = /(?:^|\.)("([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s*$/.exec(item)
  if (identMatch) return identMatch[2] ?? identMatch[3] ?? null
  return null
}

export function extractColumnExpression(sql: string, column: string): string | null {
  const clause = topLevelSelectClause(sql)
  if (!clause) return null
  const needle = column.toLowerCase()
  for (const item of splitTopLevelItems(clause)) {
    const name = outputNameOf(item)
    if (name && name.toLowerCase() === needle) return normalizeUnquotedWhitespace(item)
  }
  return null
}
