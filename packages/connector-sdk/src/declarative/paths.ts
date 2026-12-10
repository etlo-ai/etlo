const BODY_PATH = /^[^.[\]]+(?:\[\d+\])*(?:\.[^.[\]]+(?:\[\d+\])*)*$/

function parseBodyPath(path: string): (string | number)[] {
  if (!BODY_PATH.test(path)) {
    throw new Error(
      'not a body path; use dots and [index], like variables.after or filterGroups[0].filters[0].value',
    )
  }
  const keys: (string | number)[] = []
  for (const part of path.split('.')) {
    const [name = '', ...indexes] = part.split('[')
    keys.push(name, ...indexes.map((index) => Number(index.slice(0, -1))))
  }
  return keys
}

function containerKind(value: unknown) {
  if (Array.isArray(value)) return 'an array'
  if (typeof value === 'object') return 'an object'
  return `a ${typeof value}`
}

function ensureBranchContainer(
  current: Record<string | number, unknown>,
  key: string | number,
  at: string,
  wantsArray: boolean,
): Record<string | number, unknown> {
  const child = current[key]
  if (child === undefined || child === null) {
    const created = wantsArray ? [] : {}
    current[key] = created
    return created as Record<string | number, unknown>
  }
  const matches = wantsArray ? Array.isArray(child) : typeof child === 'object' && !Array.isArray(child)
  if (!matches) {
    throw new Error(
      `${at} in the body is ${containerKind(child)}, not ${wantsArray ? 'an array' : 'an object'}`,
    )
  }
  return child as Record<string | number, unknown>
}

export function setPath(root: Record<string, unknown>, path: string, value: unknown) {
  const keys = parseBodyPath(path)
  let current = root as Record<string | number, unknown>
  let at = ''
  for (const [i, key] of keys.entries()) {
    at += typeof key === 'number' ? `[${key}]` : at ? `.${key}` : key
    if (i === keys.length - 1) {
      current[key] = value
      return
    }
    current = ensureBranchContainer(current, key, at, typeof keys[i + 1] === 'number')
  }
}

const EVERY = Symbol('every element')

type PathKey = string | number | typeof EVERY

const READ_SEGMENT = /^([^[\]]*)((?:\[(?:\*|\d+)\])*)$/

function readKeys(path: string): PathKey[] | undefined {
  const keys: PathKey[] = []
  for (const segment of path.split('.')) {
    const match = READ_SEGMENT.exec(segment)
    if (!match) return undefined
    if (match[1]) keys.push(match[1])
    for (const [, index] of (match[2] ?? '').matchAll(/\[(\*|\d+)\]/g)) {
      keys.push(index === '*' ? EVERY : Number(index))
    }
  }
  return keys
}

const MOST_PATHS_KEPT = 10_000
const keysByPath = new Map<string, PathKey[] | undefined>()

function compiledKeys(path: string) {
  if (keysByPath.has(path)) return keysByPath.get(path)
  if (keysByPath.size >= MOST_PATHS_KEPT) keysByPath.clear()
  const keys = readKeys(path)
  keysByPath.set(path, keys)
  return keys
}

export function readPath(value: unknown, path: string): unknown {
  if (!path) return value
  const keys = compiledKeys(path)
  return keys && readKeysOf(value, keys, 0)
}

function readKeysOf(value: unknown, keys: readonly PathKey[], from: number): unknown {
  let current = value
  for (let at = from; at < keys.length; at++) {
    const key = keys[at]
    if (key === undefined) continue
    if (key === EVERY) {
      if (!Array.isArray(current)) return undefined
      const read = current.map((item) => readKeysOf(item, keys, at + 1))
      if (!keys.includes(EVERY, at + 1)) return read
      return read.flatMap((list) => (Array.isArray(list) ? list : []))
    }
    current = typeof key === 'number' ? ownElement(current, key) : ownField(current, key)
  }
  return current
}

const ownElement = (value: unknown, index: number) => (Array.isArray(value) ? value[index] : undefined)

const ownField = (value: unknown, field: string) =>
  value !== null && typeof value === 'object' && Object.hasOwn(value, field)
    ? (value as Record<string, unknown>)[field]
    : undefined

export function readFirst(value: unknown, paths: readonly string[]): unknown {
  let read: unknown
  for (const path of paths) {
    read = readPath(value, path)
    if (read !== undefined && read !== null && read !== '') return read
  }
  return read
}

function hasKeyStep(current: unknown, key: string | number): { ok: true; value: unknown } | { ok: false } {
  if (typeof key === 'number') {
    if (!Array.isArray(current) || key >= current.length) return { ok: false }
    return { ok: true, value: current[key] }
  }
  if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) return { ok: false }
  return { ok: true, value: (current as Record<string, unknown>)[key] }
}

function hasEveryElement(current: unknown, keys: readonly PathKey[], at: number): boolean {
  if (!Array.isArray(current)) return false
  if (at === keys.length - 1) return true
  return current.some((item) => hasKeysOf(item, keys, at + 1))
}

function hasKeysOf(value: unknown, keys: readonly PathKey[], from: number): boolean {
  let current = value
  for (let at = from; at < keys.length; at++) {
    const key = keys[at]
    if (key === undefined) return false
    if (key === EVERY) return hasEveryElement(current, keys, at)
    const next = hasKeyStep(current, key)
    if (!next.ok) return false
    current = next.value
  }
  return true
}

export function hasPath(value: unknown, path: string): boolean {
  if (!path) return true
  const keys = compiledKeys(path)
  return keys !== undefined && hasKeysOf(value, keys, 0)
}
