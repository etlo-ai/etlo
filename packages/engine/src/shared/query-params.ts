import type { MaskSecrets } from './masking.ts'

export type QueryParam = string | number | boolean
export type QueryParams = Record<string, QueryParam>

const TOKEN = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(p\d+)\b/g

export function inlineParams(sql: string, params: QueryParams): string {
  return sql.replace(TOKEN, (match, name: string | undefined) => {
    if (name === undefined) return match
    if (!(name in params)) {
      throw new Error(`Parameter ${match} has no value; compile the SQL with compileFilters first`)
    }
    return paramLiteral(params[name])
  })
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
