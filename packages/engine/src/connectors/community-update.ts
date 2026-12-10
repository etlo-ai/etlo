import { createHash } from 'node:crypto'
import { parseCommunityId, scriptsNamed, versionIsNewer } from '@etlo/connector-sdk'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import type { AddedFrom, CommunitySpec, ConnectorCopy } from './registry.ts'

const VALUE_KEYS = ['default', 'value']

export function newerVersionOf(addedFrom: AddedFrom | null, held: Map<string, string>) {
  if (!addedFrom) return null
  const version = held.get(addedFrom.connector)
  if (version === undefined || !versionIsNewer(version, addedFrom.version)) return null
  return version
}

export function specsMatch(copy: unknown, added: unknown) {
  return canonicalJson(copy) === canonicalJson(added)
}

export function specsMatchIgnoringId(copy: unknown, added: unknown) {
  return canonicalJson(withoutId(copy)) === canonicalJson(withoutId(added))
}

export function specContentHash(spec: unknown) {
  return createHash('sha256')
    .update(canonicalJson(withoutId(spec)))
    .digest('hex')
}

export function isCopyEdited(copy: unknown, addedFrom: AddedFrom | null): boolean | null {
  if (!addedFrom?.baseHash) return null
  return specContentHash(copy) !== addedFrom.baseHash
}

export function allocateLocalId(communityId: string, taken: ReadonlySet<string>): string {
  const parsed = parseCommunityId(communityId)
  if (!parsed) throw new Error(`Community id "${communityId}" must be @author/slug`)
  if (!taken.has(parsed.slug)) return parsed.slug
  const authorPart = parsed.author.replaceAll('-', '_')
  const maxSlug = Math.max(1, 63 - 1 - authorPart.length)
  const withAuthor = `${parsed.slug.slice(0, maxSlug)}_${authorPart}`
  if (!taken.has(withAuthor)) return withAuthor
  for (let n = 2; ; n++) {
    const suffix = `_${n}`
    const candidate = `${withAuthor.slice(0, 63 - suffix.length)}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

export async function buildCommunityCopy(
  connector: CommunitySpec,
  verb: 'added' | 'updated',
  localId: string,
): Promise<ConnectorCopy> {
  const parsedId = parseCommunityId(connector.id)
  if (!parsedId) {
    throw new Error(`Community id "${connector.id}" must be @author/slug, so it can't be ${verb}`)
  }
  const carried = secretWithValue(connector.spec)
  if (carried) {
    throw new Error(
      `Community connector "${connector.id}" carries a value in its secret setting "${carried}"; a spec holds no values, so it can't be ${verb}`,
    )
  }
  const [scripted] = scriptsNamed(connector.spec)
  if (scripted) {
    throw new Error(
      `Community connector "${connector.id}" has a stream script (${scripted.where} has ${scripted.script}), and a connector with a stream script stays in the project it was written in, so it can't be ${verb}; build the connector in this project instead, where the agent can write its script`,
    )
  }
  const { parseConnectorSpec } = await loadDeclarativeSdk()
  const parsed = parseConnectorSpec(connector.spec)
  if ('problems' in parsed) {
    const problems = parsed.problems.map((problem) => problem.message).join('; ')
    throw new Error(
      `Community connector "${connector.id}" can't be read by this version of Etlo: ${problems}`,
    )
  }
  if (parsed.spec.id !== parsedId.slug) {
    throw new Error(
      `The community's "${connector.id}" holds a spec with id "${parsed.spec.id}", not "${parsedId.slug}"; it can't be ${verb}`,
    )
  }
  const input =
    localId === parsed.spec.id
      ? connector.spec
      : { ...(connector.spec as Record<string, unknown>), id: localId }
  const localParsed = localId === parsed.spec.id ? parsed : parseConnectorSpec(input)
  if ('problems' in localParsed) {
    const problems = localParsed.problems.map((problem) => problem.message).join('; ')
    throw new Error(`Community connector "${connector.id}" can't be saved as "${localId}": ${problems}`)
  }
  const from: AddedFrom = {
    connector: connector.id,
    version: connector.version,
    baseHash: specContentHash(connector.spec),
  }
  return { spec: localParsed.spec, facts: localParsed.facts, input, from }
}

function secretWithValue(raw: unknown) {
  if (typeof raw !== 'object' || raw === null) return null
  const fields: unknown = (raw as Record<string, unknown>).config
  if (!Array.isArray(fields)) return null
  for (const field of fields) {
    if (typeof field !== 'object' || field === null) continue
    const setting = field as Record<string, unknown>
    if (setting.type !== 'secret') continue
    if (VALUE_KEYS.some((key) => setting[key] !== undefined)) return String(setting.key)
  }
  return null
}

function canonicalJson(value: unknown) {
  return JSON.stringify(sortedKeys(value))
}

function withoutId(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const { id: _ignored, ...rest } = value as Record<string, unknown>
  return rest
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys)
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
  return Object.fromEntries(entries.map(([key, inner]) => [key, sortedKeys(inner)]))
}
