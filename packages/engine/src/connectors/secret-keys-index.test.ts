import { describe, expect, test } from 'bun:test'
import { type SecretStore } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { ScopedSecretIndex } from './secret-keys-index.ts'

describe('ScopedSecretIndex', () => {
  test('writes the key index before persisting values so a failed index write leaves no unindexed secret', async () => {
    const backing = memorySecrets()
    const flaky: SecretStore = {
      get: (scope, key) => backing.get(scope, key),
      delete: (scope, key) => backing.delete(scope, key),
      set: async (scope, key, value) => {
        if (key === '_secretKeys') throw new Error('keychain unavailable')
        await backing.set(scope, key, value)
      },
    }
    const index = new ScopedSecretIndex(flaky)

    await expect(index.writeScope('s1', { api_key: 'top-secret' })).rejects.toThrow('keychain unavailable')
    expect(await backing.get('s1', 'api_key')).toBeNull()
  })

  test('deleteAll retains any key whose deletion threw so masking and later cleanup still find it', async () => {
    const backing = memorySecrets()
    let failDelete = true
    const flaky: SecretStore = {
      get: (scope, key) => backing.get(scope, key),
      set: (scope, key, value) => backing.set(scope, key, value),
      delete: async (scope, key) => {
        if (failDelete && key === 'api_key') throw new Error('busy')
        await backing.delete(scope, key)
      },
    }
    const index = new ScopedSecretIndex(flaky)
    await index.writeScope('s1', { api_key: 'kept-secret', token: 'gone-token' })
    expect(await index.trackedScopes()).toEqual(['s1'])

    await index.deleteAll('s1', [])

    expect(await backing.get('s1', 'token')).toBeNull()
    expect(await index.trackedScopes()).toEqual(['s1'])
    expect(await index.forMasking('s1', [])).toEqual({ api_key: 'kept-secret' })

    failDelete = false
    await index.deleteAll('s1', [])
    expect(await index.trackedScopes()).toEqual([])
    expect(await index.forMasking('s1', [])).toEqual({})
  })

  test('deleteAll does not throw when rewriting the scope index fails while another scope remains', async () => {
    const backing = memorySecrets()
    let failScopeRewrite = false
    const flaky: SecretStore = {
      get: (scope, key) => backing.get(scope, key),
      delete: (scope, key) => backing.delete(scope, key),
      set: async (scope, key, value) => {
        if (failScopeRewrite && key === '_secretScopes') throw new Error('keychain locked')
        await backing.set(scope, key, value)
      },
    }
    const index = new ScopedSecretIndex(flaky)
    await index.writeScope('s1', { api_key: 'secret-one' })
    await index.writeScope('s2', { api_key: 'secret-two' })

    failScopeRewrite = true
    await expect(index.deleteAll('s1', [])).resolves.toBeUndefined()
    expect(await backing.get('s1', 'api_key')).toBeNull()
  })

  test('backfills pre-upgrade credentials into the key and scope indexes on first read or rotation', async () => {
    const store = memorySecrets()
    await store.set('s1', 'api_key', 'pre-upgrade-secret')
    await store.set('s2', 'token', 'old-token')
    await store.set('s3', 'api_key', 'key-indexed-only')
    await store.set('s3', '_secretKeys', JSON.stringify(['api_key']))
    const index = new ScopedSecretIndex(store)

    expect(await index.readValues('s1', ['api_key'])).toEqual({ api_key: 'pre-upgrade-secret' })
    await index.replaceIfPresent('s2', 'token', 'rotated-token')
    expect(await index.forMasking('s3', [])).toEqual({ api_key: 'key-indexed-only' })
    expect(await index.trackedScopes()).toEqual(['s1', 's2', 's3'])
    expect(await index.forMasking('s1', [])).toEqual({ api_key: 'pre-upgrade-secret' })
    expect(await index.forMasking('s2', [])).toEqual({ token: 'rotated-token' })

    await index.deleteAll('s1', [])
    expect(await store.get('s1', 'api_key')).toBeNull()
    expect(await index.trackedScopes()).toEqual(['s2', 's3'])
  })

  test('concurrent deleteAll and writeScope on the same scope never leave a saved secret untracked', async () => {
    const backing = memorySecrets()
    let releaseDelete: (() => void) | undefined
    const deleteBlocked = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
    let deleting = false
    const slow: SecretStore = {
      get: (scope, key) => backing.get(scope, key),
      set: (scope, key, value) => backing.set(scope, key, value),
      delete: async (scope, key) => {
        if (scope === 'connector:c1' && key === 'api_key' && !deleting) {
          deleting = true
          await deleteBlocked
        }
        await backing.delete(scope, key)
      },
    }
    const index = new ScopedSecretIndex(slow)
    await index.writeScope('connector:c1', { api_key: 'first-secret' })

    const deletion = index.deleteAll('connector:c1', ['api_key'])
    const save = index.writeScope('connector:c1', { api_key: 'second-secret' })
    releaseDelete!()
    await Promise.all([deletion, save])

    expect(await index.trackedScopes()).toEqual(['connector:c1'])
    expect(await index.forMasking('connector:c1', [])).toEqual({ api_key: 'second-secret' })
  })
})
