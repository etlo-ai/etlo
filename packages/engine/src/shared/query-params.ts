import type { MaskSecrets } from './masking.ts'

export type QueryParam = string | number | boolean
export type QueryParams = Record<string, QueryParam>

const IDENT_CHAR = /[A-Za-z0-9_$]/
const WORD_CHAR = /[A-Za-z0-9_]/
const DOLLAR_TAG = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/
const PARAM_REF = /^\$(p\d+)/

function skipLineComment(sql: string, start: number): number {
  let i = start + 2
  while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++
  return i
}

function skipBlockComment(sql: string, start: number): number {
  let i = start + 2
  let depth = 1
  while (i < sql.length && depth > 0) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth++
      i += 2
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--
      i += 2
    } else {
      i++
    }
  }
  return i
}

function skipQuoted(sql: string, start: number, quote: string, backslashEscape: boolean): number {
  let i = start + 1
  while (i < sql.length) {
    const ch = sql[i]
    if (backslashEscape && ch === '\\' && i + 1 < sql.length) {
      i += 2
    } else if (ch === quote) {
      if (sql[i + 1] === quote) i += 2
      else return i + 1
    } else {
      i++
    }
  }
  return i
}

function skipDollarQuoted(sql: string, start: number, tag: string): number {
  const close = sql.indexOf(tag, start + tag.length)
  return close === -1 ? sql.length : close + tag.length
}

function isEscapeStringStart(sql: string, i: number): boolean {
  const ch = sql[i]
  if ((ch !== 'e' && ch !== 'E') || sql[i + 1] !== "'") return false
  return i === 0 || !IDENT_CHAR.test(sql[i - 1] ?? '')
}

function skipNonParamToken(sql: string, i: number): number | null {
  const ch = sql[i]
  const next = sql[i + 1]
  if (ch === '-' && next === '-') return skipLineComment(sql, i)
  if (ch === '/' && next === '*') return skipBlockComment(sql, i)
  if (isEscapeStringStart(sql, i)) return skipQuoted(sql, i + 1, "'", true)
  if (ch === "'") return skipQuoted(sql, i, "'", false)
  if (ch === '"') return skipQuoted(sql, i, '"', false)
  return null
}

function matchParam(sql: string, i: number): { name: string; raw: string; end: number } | null {
  const paramMatch = PARAM_REF.exec(sql.slice(i))
  const name = paramMatch?.[1]
  if (!paramMatch || name === undefined) return null
  const end = i + paramMatch[0].length
  if (WORD_CHAR.test(sql[end] ?? '')) return null
  return { name, raw: paramMatch[0], end }
}

function lookupParam(params: QueryParams, name: string, raw: string): string {
  if (!Object.hasOwn(params, name)) {
    throw new Error(`Parameter ${raw} has no value; compile the SQL with compileFilters first`)
  }
  return paramLiteral(params[name])
}

export function inlineParams(sql: string, params: QueryParams): string {
  let out = ''
  let i = 0
  let copyFrom = 0
  while (i < sql.length) {
    const skipped = skipNonParamToken(sql, i)
    if (skipped !== null) {
      i = skipped
      continue
    }
    if (sql[i] === '$') {
      const tagMatch = DOLLAR_TAG.exec(sql.slice(i))
      if (tagMatch) {
        i = skipDollarQuoted(sql, i, tagMatch[0])
        continue
      }
      const param = matchParam(sql, i)
      if (param) {
        out += sql.slice(copyFrom, i) + lookupParam(params, param.name, param.raw)
        i = param.end
        copyFrom = param.end
        continue
      }
    }
    i++
  }
  return copyFrom === 0 ? sql : out + sql.slice(copyFrom)
}

export async function inlineMaskedParams(
  sql: string,
  params: QueryParams,
  mask: MaskSecrets,
): Promise<string> {
  const stringEntries = Object.entries(params).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  )
  const texts = [sql, ...stringEntries.map(([, value]) => value)]
  const [maskedSql = '', ...maskedValues] = await mask(texts)
  if (stringEntries.length === 0) return inlineParams(maskedSql, params)
  const maskedParams: QueryParams = { ...params }
  stringEntries.forEach(([key], index) => {
    maskedParams[key] = maskedValues[index] ?? ''
  })
  return inlineParams(maskedSql, maskedParams)
}

function paramLiteral(value: unknown): string {
  if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE'
  throw new Error(
    `Cannot write a ${typeof value} filter value as a SQL literal; only text, numbers and booleans can be inlined`,
  )
}
