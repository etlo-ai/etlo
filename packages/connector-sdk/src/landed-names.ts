import {
  createRedactor,
  MIN_REDACTED_SECRET_LENGTH,
  type LandedName,
  type LandedNames,
  type StreamSchema,
} from './connector.ts'
import { columnName } from './normalize.ts'

export interface NamedSource {
  source: string
  written?: string
}

export interface NameClash {
  wanted: string
  kept: { source: string }
  suffixed: { source: string; name: string }[]
}

export interface PinnedNames {
  names: string[]
  clashes: NameClash[]
}

export interface WarehouseNames {
  names: string[]
  notes: string[]
}

interface Wanted {
  index: number
  source: string
  name: string
}

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

const olderFirst = (a: Wanted, b: Wanted) => a.index - b.index

function groupedByName(wanted: Wanted[]) {
  const groups = new Map<string, Wanted[]>()
  for (const each of wanted) groups.set(each.name, [...(groups.get(each.name) ?? []), each])
  return groups
}

function nextSuffix(name: string, taken: Set<string>) {
  let n = 2
  while (taken.has(`${name}_${n}`)) n++
  const suffixed = `${name}_${n}`
  taken.add(suffixed)
  return suffixed
}

export function pinWarehouseNames(
  items: readonly NamedSource[],
  given: readonly LandedName[],
  reserved: readonly LandedName[] = [],
): PinnedNames {
  const wanted: Wanted[] = items.map((item, index) => ({
    index,
    source: item.source,
    name: columnName(item.written ?? item.source),
  }))
  const names: string[] = Array.from({ length: wanted.length })
  const givenTo = new Map(given.map(({ name, source }) => [source, name]))
  const reservedNames = new Set(reserved.map(({ name }) => name))
  const holderOf = new Map([...given, ...reserved].map(({ name, source }) => [name, source]))
  const pinnedTaken = new Set<string>()
  const fresh = wanted.filter(({ index, source }) => {
    const name = givenTo.get(source)
    if (name === undefined || reservedNames.has(name) || pinnedTaken.has(name)) return true
    pinnedTaken.add(name)
    holderOf.set(name, source)
    names[index] = name
    return false
  })
  const groups = groupedByName(fresh)
  const taken = new Set([...holderOf.keys(), ...groups.keys()])
  const clashes: NameClash[] = []
  for (const name of [...groups.keys()].toSorted(byCodePoint)) {
    const [oldest, ...newer] = (groups.get(name) ?? []).toSorted(olderFirst)
    if (!oldest) continue
    const holder = holderOf.get(name)
    if (holder === undefined) names[oldest.index] = name
    const kept = holder === undefined ? oldest : { source: holder }
    const others = holder === undefined ? newer : [oldest, ...newer]
    const clash: NameClash = { wanted: name, kept, suffixed: [] }
    for (const other of others) {
      const resolved = nextSuffix(name, taken)
      names[other.index] = resolved
      clash.suffixed.push({ source: other.source, name: resolved })
    }
    if (clash.suffixed.length > 0) clashes.push(clash)
  }
  return { names, clashes }
}

const listed = (items: string[]) =>
  items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

export function formatClashNote(what: (sources: string) => string, { wanted, kept, suffixed }: NameClash) {
  const sources = listed([kept.source, ...suffixed.map(({ source }) => source)])
  const lands = suffixed.map(({ source, name }, i) =>
    i ? `${source} as ${name}` : `${source} lands as ${name}`,
  )
  const all = suffixed.length > 1 ? 'all' : 'both'
  return `${what(sources)} would ${all} land as ${wanted}, so ${listed(lands)}`
}

export function landedOf(streams: readonly StreamSchema[]): LandedNames[] {
  return streams.flatMap(({ name, sourceNames }) =>
    sourceNames
      ? [
          {
            name,
            source: sourceNames.stream,
            columns: Object.entries(sourceNames.columnSources).map(([column, source]) => ({
              name: column,
              source,
            })),
          },
        ]
      : [],
  )
}

interface SecretForms {
  literals: string[]
  normalized: string[]
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function secretForms(secrets: Record<string, string | undefined>): SecretForms {
  const literals = new Set<string>()
  const normalized = new Set<string>()
  for (const value of Object.values(secrets)) {
    if (typeof value !== 'string' || value.length < MIN_REDACTED_SECRET_LENGTH) continue
    literals.add(value.toLowerCase())
    const norm = columnName(value)
    if (norm !== 'column' && norm.length >= MIN_REDACTED_SECRET_LENGTH) {
      literals.add(norm)
      normalized.add(norm)
    }
  }
  return {
    literals: [...literals].toSorted((a, b) => b.length - a.length),
    normalized: [...normalized].toSorted((a, b) => b.length - a.length),
  }
}

function matchesForms(name: string, forms: SecretForms): boolean {
  const lower = name.toLowerCase()
  const norm = columnName(name)
  for (const form of forms.literals) {
    if (lower.includes(form) || norm.includes(form)) return true
  }
  return false
}

function containsSecretNameWith(
  name: string,
  redactor: (text: string) => string,
  forms: SecretForms,
): boolean {
  if (redactor(name) !== name) return true
  return matchesForms(name, forms)
}

function maskSecretNameWith(name: string, redactor: (text: string) => string, forms: SecretForms): string {
  let masked = redactor(name)
  for (const form of forms.literals) {
    masked = masked.replace(new RegExp(escapeRegex(form), 'gi'), '***')
  }
  if (matchesForms(masked, forms)) {
    for (const norm of forms.normalized) {
      const parts = norm.split('_').filter(Boolean).map(escapeRegex)
      if (parts.length > 1) {
        masked = masked.replace(new RegExp(parts.join('[^a-zA-Z0-9]*'), 'gi'), '***')
      }
    }
  }
  return matchesForms(masked, forms) ? '***' : masked
}

export function containsSecretName(name: string, secrets: Record<string, string | undefined>): boolean {
  return containsSecretNameWith(name, createRedactor(secrets), secretForms(secrets))
}

export function maskSecretName(name: string, secrets: Record<string, string | undefined>): string {
  return maskSecretNameWith(name, createRedactor(secrets), secretForms(secrets))
}

export function secretNamed(names: readonly string[], secrets: Record<string, string | undefined>): string[] {
  if (names.length === 0) return []
  const redactor = createRedactor(secrets)
  const forms = secretForms(secrets)
  const masked: string[] = []
  for (const name of names) {
    if (containsSecretNameWith(name, redactor, forms)) {
      masked.push(maskSecretNameWith(name, redactor, forms))
    }
  }
  return masked
}
