const RAW_JSON_KEY = '__etlo_raw_json'
const RAW_JSON_BRAND = '__etlo_raw_json_brand'
const RAW_JSON_MARKER = 1n

export interface RawJson {
  readonly [RAW_JSON_KEY]: string
  readonly [RAW_JSON_BRAND]: bigint
}

export const rawJson = (text: string): RawJson => ({
  [RAW_JSON_KEY]: text,
  [RAW_JSON_BRAND]: RAW_JSON_MARKER,
})

export function isRawJson(value: unknown): value is RawJson {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    record[RAW_JSON_BRAND] === RAW_JSON_MARKER &&
    typeof record[RAW_JSON_KEY] === 'string' &&
    Object.keys(record).length === 2
  )
}

export const rawJsonText = (value: RawJson) => value[RAW_JSON_KEY]

const jsonWithRaw = JSON as typeof JSON & { rawJSON(text: string): unknown }

export function parsePreservingNumbers(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === 'number' && context?.source !== undefined ? jsonWithRaw.rawJSON(context.source) : value,
  )
}

export function canonicalJson(text: string): string | null {
  const parsed = parsePreservingNumbers(text)
  return parsed === null ? null : JSON.stringify(parsed)
}
