import { APP_SECRET_SCOPE, type SecretStore } from '../workspace/secrets.ts'

const SECRET_KEYS_KEY = '_secretKeys'
const SECRET_SCOPES_KEY = '_secretScopes'

export class ScopedSecretIndex {
  private readonly queues = new Map<string, Promise<unknown>>()
  private scopesQueue: Promise<unknown> = Promise.resolve()

  constructor(private readonly store: SecretStore) {}

  async readValues(scope: string, keys: readonly string[]): Promise<Record<string, string>> {
    const secrets = await this.rawValues(scope, keys)
    const found = Object.keys(secrets)
    if (found.length > 0) await this.backfillMissing(scope, found)
    return secrets
  }

  async forMasking(scope: string, declared: readonly string[]): Promise<Record<string, string>> {
    const tracked = await this.trackedKeys(scope)
    const keys = [...new Set([...declared, ...tracked])]
    if (keys.length === 0) return {}
    const secrets = await this.rawValues(scope, keys)
    const found = Object.keys(secrets)
    if (found.length > 0) await this.backfillMissing(scope, found, tracked)
    return secrets
  }

  trackedScopes(): Promise<string[]> {
    return this.readList(APP_SECRET_SCOPE, SECRET_SCOPES_KEY)
  }

  async saveScope(
    scope: string,
    fields: readonly string[],
    secrets: Record<string, string>,
    after?: () => Promise<void>,
  ) {
    await this.serialize(scope, async () => {
      const stored = await this.rawValues(scope, fields)
      const cleared = Object.keys(stored).filter((key) => !(key in secrets))
      for (const key of cleared) await this.store.delete(scope, key)
      await this.removeKeys(scope, cleared)
      await this.writeValues(scope, secrets)
      if (after) await after()
    })
  }

  async writeScope(scope: string, secrets: Record<string, string>, after?: () => Promise<void>) {
    await this.serialize(scope, async () => {
      await this.writeValues(scope, secrets)
      if (after) await after()
    })
  }

  async replaceIfPresent(scope: string, key: string, value: string) {
    await this.serialize(scope, async () => {
      if ((await this.store.get(scope, key)) === null) return
      await this.addKeys(scope, [key])
      await this.store.set(scope, key, value)
    })
  }

  async deleteKeys(scope: string, keys: readonly string[]) {
    await this.serialize(scope, async () => {
      for (const key of keys) await this.store.delete(scope, key)
      await this.removeKeys(scope, keys)
    })
  }

  async deleteAll(scope: string, declared: readonly string[]) {
    await this.serialize(scope, async () => {
      const keys = [...new Set([...declared, ...(await this.trackedKeys(scope))])]
      const failed: string[] = []
      for (const key of keys) {
        try {
          await this.store.delete(scope, key)
        } catch {
          failed.push(key)
        }
      }
      if (failed.length === 0) {
        await this.store.delete(scope, SECRET_KEYS_KEY).catch(() => {})
        await this.unregisterScope(scope).catch(() => {})
      } else {
        await this.registerScope(scope).catch(() => {})
        await this.store.set(scope, SECRET_KEYS_KEY, JSON.stringify(failed)).catch(() => {})
      }
    })
  }

  private serialize<T>(scope: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(scope) ?? Promise.resolve()
    const next = previous.then(work, work)
    const settled = next.then(
      () => {},
      () => {},
    )
    this.queues.set(scope, settled)
    void settled.then(() => {
      if (this.queues.get(scope) === settled) this.queues.delete(scope)
    })
    return next
  }

  private serializeScopes<T>(work: () => Promise<T>): Promise<T> {
    const next = this.scopesQueue.then(work, work)
    this.scopesQueue = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private async readList(scope: string, key: string): Promise<string[]> {
    const saved = await this.store.get(scope, key)
    if (saved === null) return []
    return JSON.parse(saved) as string[]
  }

  private async addToList(scope: string, key: string, items: readonly string[]) {
    if (items.length === 0) return
    const current = await this.readList(scope, key)
    const next = [...new Set([...current, ...items])]
    if (next.length === current.length) return
    await this.store.set(scope, key, JSON.stringify(next))
  }

  private async removeFromList(scope: string, key: string, items: readonly string[]) {
    if (items.length === 0) return
    const dropped = new Set(items)
    const remaining = (await this.readList(scope, key)).filter((item) => !dropped.has(item))
    if (remaining.length === 0) await this.store.delete(scope, key).catch(() => {})
    else await this.store.set(scope, key, JSON.stringify(remaining))
  }

  private registerScope(scope: string) {
    return this.serializeScopes(() => this.addToList(APP_SECRET_SCOPE, SECRET_SCOPES_KEY, [scope]))
  }

  private unregisterScope(scope: string) {
    return this.serializeScopes(() => this.removeFromList(APP_SECRET_SCOPE, SECRET_SCOPES_KEY, [scope]))
  }

  private trackedKeys(scope: string): Promise<string[]> {
    return this.readList(scope, SECRET_KEYS_KEY)
  }

  private async addKeys(scope: string, keys: readonly string[]) {
    if (keys.length === 0) return
    await this.registerScope(scope)
    await this.addToList(scope, SECRET_KEYS_KEY, keys)
  }

  private async removeKeys(scope: string, keys: readonly string[]) {
    if (keys.length === 0) return
    const dropped = new Set(keys)
    const remaining = (await this.trackedKeys(scope)).filter((key) => !dropped.has(key))
    if (remaining.length === 0) {
      await this.store.delete(scope, SECRET_KEYS_KEY).catch(() => {})
      await this.unregisterScope(scope).catch(() => {})
    } else {
      await this.store.set(scope, SECRET_KEYS_KEY, JSON.stringify(remaining))
    }
  }

  private async rawValues(scope: string, keys: readonly string[]): Promise<Record<string, string>> {
    if (keys.length === 0) return {}
    const values = await Promise.all(keys.map((key) => this.store.get(scope, key)))
    const secrets: Record<string, string> = {}
    keys.forEach((key, index) => {
      const value = values[index]
      if (value) secrets[key] = value
    })
    return secrets
  }

  private async writeValues(scope: string, secrets: Record<string, string>) {
    const entries = Object.entries(secrets)
    const added = entries.filter(([, value]) => Boolean(value)).map(([key]) => key)
    const removed = entries.filter(([, value]) => !value).map(([key]) => key)
    await this.addKeys(scope, added)
    for (const [key, value] of entries) {
      if (value) await this.store.set(scope, key, value)
      else await this.store.delete(scope, key)
    }
    await this.removeKeys(scope, removed)
  }

  private async backfillMissing(scope: string, found: readonly string[], alreadyTracked?: readonly string[]) {
    try {
      const [tracked, scopes] = await Promise.all([
        alreadyTracked !== undefined ? Promise.resolve(alreadyTracked) : this.trackedKeys(scope),
        this.trackedScopes(),
      ])
      const trackedSet = new Set(tracked)
      const missing = found.filter((key) => !trackedSet.has(key))
      if (missing.length > 0 || !scopes.includes(scope)) await this.backfill(scope, found)
    } catch {}
  }

  private async backfill(scope: string, keys: readonly string[]) {
    try {
      await this.serialize(scope, async () => {
        const stillPresent: string[] = []
        for (const key of keys) {
          if ((await this.store.get(scope, key)) !== null) stillPresent.push(key)
        }
        await this.addKeys(scope, stillPresent)
      })
    } catch {}
  }
}
