import { createRedactor, redact } from '@etlo/connector-sdk'
import { agentApiKeys } from './agent/providers.ts'
import { COMMUNITY_TOKEN_SECRET_KEY } from './community/community-publisher.ts'
import { type HostBinding, testSecretsScope } from './connectors/host-binding.ts'
import type { ConnectorEntry, ConnectorRegistry } from './connectors/registry.ts'
import { maskManySafe, type MaskSecrets } from './shared/masking.ts'
import type { FileDiff } from './workspace/history.ts'
import { APP_SECRET_SCOPE, type SecretStore } from './workspace/secrets.ts'
import type { Workspace } from './workspace/workspace.ts'

export interface EngineMaskerDeps {
  workspace: Workspace
  connectors: ConnectorRegistry
  binding: HostBinding
  secrets: SecretStore
}

export interface EngineMasker {
  mask: MaskSecrets
  maskAll: MaskSecrets
  maskAllFingerprint: () => Promise<string>
  maskHttpError: (text: string) => Promise<string>
  verifyMaskReadable: () => Promise<void>
}

function digestSecrets(values: Record<string, string>): string {
  const keys = Object.keys(values).sort()
  if (keys.length === 0) return 'empty'
  const hasher = new Bun.CryptoHasher('sha256')
  for (const key of keys) {
    hasher.update(key)
    hasher.update('\0')
    hasher.update(values[key] ?? '')
    hasher.update('\0')
  }
  return hasher.digest('hex')
}

type ScopedSecrets = readonly [scope: string, values: Record<string, string>]

function flattenScopedSecrets(entries: readonly ScopedSecrets[]) {
  const all: Record<string, string> = {}
  for (const [scope, saved] of entries) {
    for (const [key, value] of Object.entries(saved)) all[`${scope}.${key}`] = value
  }
  return all
}

export function createEngineMasker({
  workspace,
  connectors,
  binding,
  secrets,
}: EngineMaskerDeps): EngineMasker {
  async function sourceSecrets(): Promise<ScopedSecrets[]> {
    const sources = await workspace.sources()
    return Promise.all(
      sources.map(async (source) => {
        const entry = await connectors.findEntry(source.connector)
        return [source.id, await binding.forMasking(source.id, entry)] as const
      }),
    )
  }

  async function testAndTrackedSecrets(sourceScopes: ReadonlySet<string>): Promise<ScopedSecrets[]> {
    const [entries, trackedScopes] = await Promise.all([connectors.entries(), binding.trackedScopes()])
    const byScope = new Map<string, ConnectorEntry | null>()
    for (const entry of entries) {
      const scope = testSecretsScope(entry.id)
      if (!byScope.has(scope)) byScope.set(scope, entry)
    }
    for (const scope of trackedScopes) {
      if (!sourceScopes.has(scope) && !byScope.has(scope)) byScope.set(scope, null)
    }
    return Promise.all(
      [...byScope.entries()].map(
        async ([scope, entry]) => [scope, await binding.forMasking(scope, entry)] as const,
      ),
    )
  }

  async function appSecrets(): Promise<ScopedSecrets> {
    const [apiKeys, communityToken] = await Promise.all([
      agentApiKeys(secrets),
      secrets.get(APP_SECRET_SCOPE, COMMUNITY_TOKEN_SECRET_KEY),
    ])
    const values: Record<string, string> = { ...apiKeys }
    if (communityToken) values[COMMUNITY_TOKEN_SECRET_KEY] = communityToken
    return [APP_SECRET_SCOPE, values]
  }

  async function allSecrets(): Promise<Record<string, string>> {
    const [sources, app] = await Promise.all([sourceSecrets(), appSecrets()])
    const sourceScopes = new Set(sources.map(([scope]) => scope))
    const others = await testAndTrackedSecrets(sourceScopes)
    return flattenScopedSecrets([...sources, ...others, app])
  }

  let cachedSourceRedactor: { digest: string; redactor: (text: string) => string } | null = null
  let cachedAllRedactor: { digest: string; redactor: (text: string) => string } | null = null

  function sourceRedactorFor(values: Record<string, string>) {
    const digest = digestSecrets(values)
    if (cachedSourceRedactor !== null && cachedSourceRedactor.digest === digest) {
      return cachedSourceRedactor.redactor
    }
    const redactor = createRedactor(values)
    cachedSourceRedactor = { digest, redactor }
    return redactor
  }

  function allRedactorFor(values: Record<string, string>) {
    const digest = digestSecrets(values)
    if (cachedAllRedactor !== null && cachedAllRedactor.digest === digest) {
      return cachedAllRedactor.redactor
    }
    const redactor = createRedactor(values)
    cachedAllRedactor = { digest, redactor }
    return redactor
  }

  return {
    async verifyMaskReadable() {
      const [sources, entries] = await Promise.all([workspace.sources(), connectors.entries()])
      const known = new Set(entries.map((entry) => entry.id))
      const missing = [...new Set(sources.map((source) => source.connector))].filter((id) => !known.has(id))
      if (missing.length > 0) await Promise.all(missing.map((id) => connectors.findEntry(id)))
    },
    async mask(texts) {
      if (texts.every((text) => text === '')) return texts
      const redactor = sourceRedactorFor(flattenScopedSecrets(await sourceSecrets()))
      return texts.map(redactor)
    },
    async maskAll(texts) {
      if (texts.every((text) => text === '')) return texts
      const redactor = allRedactorFor(await allSecrets())
      return texts.map(redactor)
    },
    async maskAllFingerprint() {
      return digestSecrets(await allSecrets())
    },
    async maskHttpError(text) {
      if (text === '') return text
      return redact(text, await allSecrets())
    },
  }
}

const HISTORY_MASK_FALLBACK = 'Hidden because saved secrets could not be read for redaction.'

export async function maskHistoryDiff(diffs: FileDiff[], maskAll: MaskSecrets): Promise<FileDiff[]> {
  const texts: string[] = []
  for (const entry of diffs) {
    if (entry.before !== null) texts.push(entry.before)
    if (entry.after !== null) texts.push(entry.after)
  }
  if (texts.length === 0) return diffs
  const masked = await maskManySafe(texts, maskAll, HISTORY_MASK_FALLBACK)
  let at = 0
  return diffs.map((entry) => ({
    ...entry,
    before: entry.before === null ? null : (masked[at++] ?? HISTORY_MASK_FALLBACK),
    after: entry.after === null ? null : (masked[at++] ?? HISTORY_MASK_FALLBACK),
  }))
}
