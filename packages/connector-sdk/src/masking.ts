import { createRedactor } from './connector.ts'

export const MIN_MASKED_VALUE = 8

const CREDENTIAL_KEY = /token|secret|session|auth|password|passwd|api[-_ ]?key|apikey|csrf|xsrf/i

const JWT = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g

export function valueMasker(values: Iterable<string>) {
  const unique = [...new Set(values)].filter((value) => value.length >= MIN_MASKED_VALUE)
  if (unique.length === 0) return null
  const secrets: Record<string, string> = {}
  for (const [index, value] of unique.entries()) secrets[index] = value
  return createRedactor(secrets)
}

export function maskValues(text: string, values: Iterable<string>) {
  return valueMasker(values)?.(text) ?? text
}

export function maskJwts(text: string) {
  return text.replaceAll(JWT, '***')
}

export interface DeepMasking {
  credentialKeys?: boolean
}

export function maskDeep<T>(value: T, mask: (text: string) => string, options: DeepMasking = {}): T {
  return walk(value, mask, options.credentialKeys === true) as T
}

function walkArray(items: unknown[], mask: (text: string) => string, credentialKeys: boolean): unknown[] {
  let copy: unknown[] | undefined
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const next = walk(item, mask, credentialKeys)
    if (copy !== undefined) {
      copy.push(next)
    } else if (next !== item) {
      copy = items.slice(0, i)
      copy.push(next)
    }
  }
  return copy ?? items
}

function maskFieldValue(
  key: string,
  item: unknown,
  mask: (text: string) => string,
  credentialKeys: boolean,
): unknown {
  if (credentialKeys && (typeof item === 'string' || typeof item === 'number') && CREDENTIAL_KEY.test(key)) {
    return '***'
  }
  return walk(item, mask, credentialKeys)
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
  } else {
    target[key] = value
  }
}

function copyPrefix(record: Record<string, unknown>, keys: readonly string[], upTo: number) {
  const copy: Record<string, unknown> = {}
  for (let j = 0; j < upTo; j++) {
    const prevKey = keys[j]
    if (prevKey !== undefined) setOwn(copy, prevKey, record[prevKey])
  }
  return copy
}

function walkObject(
  record: Record<string, unknown>,
  mask: (text: string) => string,
  credentialKeys: boolean,
): Record<string, unknown> {
  const keys = Object.keys(record)
  let copy: Record<string, unknown> | undefined
  for (const [i, key] of keys.entries()) {
    const item = record[key]
    const next = maskFieldValue(key, item, mask, credentialKeys)
    if (copy !== undefined) {
      setOwn(copy, key, next)
    } else if (next !== item) {
      copy = copyPrefix(record, keys, i)
      setOwn(copy, key, next)
    }
  }
  return copy ?? record
}

function walk(value: unknown, mask: (text: string) => string, credentialKeys: boolean): unknown {
  if (typeof value === 'string') return mask(value)
  if (Array.isArray(value)) return walkArray(value, mask, credentialKeys)
  if (value === null || typeof value !== 'object') return value
  return walkObject(value as Record<string, unknown>, mask, credentialKeys)
}

export function maskBody(body: string, mask: (text: string) => string) {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return mask(body)
  }
  if (parsed === null || typeof parsed !== 'object') return mask(body)
  return JSON.stringify(maskDeep(parsed, mask, { credentialKeys: true }))
}
