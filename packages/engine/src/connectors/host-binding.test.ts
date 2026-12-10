import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigField } from '@etlo/connector-sdk'
import { cleanup, onCleanup } from '../testing/harness.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { Workspace } from '../workspace/workspace.ts'
import type { NetworkAccess } from '../connector-side/session-start.ts'
import { HostBinding, testSecretsScope, UnconfirmedHosts, type SecretsFrom } from './host-binding.ts'

afterEach(cleanup)

const KEY = 'K3Y-SECRET-42'

const tool = {
  id: 'tool',
  hosts: ['{{ config.url }}'],
  configFields: [
    { key: 'url', label: 'Address', type: 'string', required: true },
    { key: 'key', label: 'API key', type: 'secret', required: true },
  ] satisfies ConfigField[],
}

async function openBinding(networkAccess: NetworkAccess = 'private') {
  const root = await mkdtemp(join(tmpdir(), 'etlo-binding-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  const workspace = new Workspace(root)
  await workspace.init(UTC)
  const secrets = memorySecrets()
  const binding = new HostBinding({ secrets, workspace, networkAccess, allowPrivateNetwork: false })
  return { binding, secrets, workspace }
}

async function addedSource(binding: HostBinding, url = 'http://127.0.0.1:8080') {
  const config = { url }
  const secrets: SecretsFrom = { kind: 'entered', typed: { key: KEY } }
  const confirmedHosts = [new URL(url).hostname]
  const access = await binding.access({ connector: tool, config, secrets, confirmedHosts })
  await binding.save(access, 'src')
}

describe("a saved source's access", () => {
  test('holds its settings, the confirmed hosts they reach and the key saved for them', async () => {
    const { binding } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://127.0.0.1:8080' }

    const access = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })

    expect(access.config).toEqual(config)
    expect(access.hosts).toEqual([{ host: '127.0.0.1', kind: 'typed' }])
    expect(access.secrets).toEqual({ key: KEY })
  })

  test("is refused, before anything is released, for a typed host its user didn't confirm", async () => {
    const { binding } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://localhost:8080' }

    const access = binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })

    await expect(access).rejects.toThrow(
      "localhost, typed into its settings but not confirmed, so nothing was sent. Confirm the host in the source's settings",
    )
  })

  test('saves a secret the connector replaces to the source, and refuses to replace anything else', async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://127.0.0.1:8080' }
    const access = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })

    await access.replaceSecret('key', 'rotated')
    await expect(access.replaceSecret('_hosts', '["evil.example"]')).rejects.toThrow(
      'not one of the connector',
    )

    expect(access.secrets).toEqual({ key: 'rotated' })
    expect(await secrets.get('src', 'key')).toBe('rotated')
    expect(await secrets.get('src', '_hosts')).toBe('["127.0.0.1"]')
  })

  test('a secret deleted while a refresh is in flight stays deleted once the refresh ends', async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://127.0.0.1:8080' }
    const access = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })

    await binding.deleteSecrets(['src'], ['key'])
    await access.replaceSecret('key', 'rotated-after-drop')

    expect(await secrets.get('src', 'key')).toBeNull()
  })
})

describe("a connector test's access", () => {
  const scope = testSecretsScope('tool')

  test('needs no confirmation of the typed host its test settings give', async () => {
    const { binding, workspace } = await openBinding()
    const config = { url: 'http://127.0.0.1:8080' }
    await workspace.saveConnectorTestConfig('tool', config)
    await binding.saveTestSecrets(tool, { key: KEY })

    const access = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope } })

    expect(access.hosts).toEqual([{ host: '127.0.0.1', kind: 'typed' }])
    expect(access.secrets).toEqual({ key: KEY })
  })

  test('is refused for a host its test key was not entered for', async () => {
    const { binding, workspace } = await openBinding()
    await workspace.saveConnectorTestConfig('tool', { url: 'http://127.0.0.1:8080' })
    await binding.saveTestSecrets(tool, { key: KEY })
    const config = { url: 'http://localhost:8080' }

    const access = binding.access({ connector: tool, config, secrets: { kind: 'saved', scope } })

    await expect(access).rejects.toThrow('now also reaches localhost')
  })

  test('binds a key saved before the host setting to the fixed hosts only', async () => {
    const { binding, workspace } = await openBinding()
    const mixed = { ...tool, hosts: ['api.example.com', '{{ config.url }}'] }
    await binding.saveTestSecrets(mixed, { key: KEY })
    await workspace.saveConnectorTestConfig('tool', { url: 'http://127.0.0.1:8080' })
    const config = { url: 'http://127.0.0.1:8080' }

    const access = binding.access({ connector: mixed, config, secrets: { kind: 'saved', scope } })

    await expect(access).rejects.toThrow('now also reaches 127.0.0.1')
  })

  test('is refused for a private typed host on an engine served to other machines', async () => {
    const { binding, workspace } = await openBinding('public')
    const config = { url: 'http://127.0.0.1:8080' }
    await workspace.saveConnectorTestConfig('tool', config)
    await binding.saveTestSecrets(tool, { key: KEY })

    const access = binding.access({ connector: tool, config, secrets: { kind: 'saved', scope } })

    await expect(access).rejects.toThrow('served to other machines')
  })

  test('fails with the host error when a setting the host reads is blank', async () => {
    const { binding } = await openBinding()

    const access = binding.access({
      connector: tool,
      config: { url: ' ' },
      secrets: { kind: 'saved', scope },
    })

    await expect(access).rejects.toThrow("isn't a host")
  })
})

describe("a new source's access", () => {
  const config = { url: 'http://127.0.0.1:8080' }

  test('holds the key entered with it, for the typed host the user confirmed just now', async () => {
    const { binding } = await openBinding()
    const secrets: SecretsFrom = { kind: 'entered', typed: { key: KEY } }

    const unconfirmed = await binding
      .access({ connector: tool, config, secrets })
      .catch((error: Error) => error)
    const access = await binding.access({ connector: tool, config, secrets, confirmedHosts: ['127.0.0.1'] })

    expect(unconfirmed).toBeInstanceOf(UnconfirmedHosts)
    expect((unconfirmed as Error).message).toBe(
      'This source would send requests and credentials to 127.0.0.1, typed into its settings. Nothing is ' +
        'sent there until the user confirms the host on the Data page.',
    )
    expect(access.secrets).toEqual({ key: KEY })
  })

  test('borrows the test key only for the hosts it was entered for, even when another is confirmed', async () => {
    const { binding, workspace } = await openBinding()
    await workspace.saveConnectorTestConfig('tool', config)
    await binding.saveTestSecrets(tool, { key: KEY })
    const secrets: SecretsFrom = { kind: 'borrowed', borrow: ['key'], typed: {} }

    const other = { url: 'http://localhost:8080' }
    const refused = await binding
      .access({ connector: tool, config: other, secrets, confirmedHosts: ['localhost'] })
      .catch((error: Error) => error)
    const access = await binding.access({ connector: tool, config, secrets, confirmedHosts: ['127.0.0.1'] })

    expect(refused).toBeInstanceOf(Error)
    expect((refused as Error).message).toContain('Re-enter the credentials for this source')
    expect(access.secrets).toEqual({ key: KEY })
  })

  test('keeps a rotation of an entered or borrowed key to itself until it is saved', async () => {
    const { binding, secrets, workspace } = await openBinding()
    await workspace.saveConnectorTestConfig('tool', config)
    await binding.saveTestSecrets(tool, { key: KEY })
    const borrowed: SecretsFrom = { kind: 'borrowed', borrow: ['key'], typed: {} }
    const access = await binding.access({
      connector: tool,
      config,
      secrets: borrowed,
      confirmedHosts: ['127.0.0.1'],
    })

    await access.replaceSecret('key', 'rotated')

    expect(access.secrets).toEqual({ key: 'rotated' })
    expect(await secrets.get(testSecretsScope('tool'), 'key')).toBe(KEY)
  })

  test('is saved as the session left it, bound to its hosts, which a sync then reaches', async () => {
    const { binding, secrets } = await openBinding()
    const entered: SecretsFrom = { kind: 'entered', typed: { key: KEY } }
    const access = await binding.access({
      connector: tool,
      config,
      secrets: entered,
      confirmedHosts: ['127.0.0.1'],
    })
    await access.replaceSecret('key', 'rotated')

    await binding.save(access, 'src')

    expect(await secrets.get('src', 'key')).toBe('rotated')
    const synced = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })
    expect(synced.secrets).toEqual({ key: 'rotated' })
  })
})

describe("an edited source's access", () => {
  const kept: SecretsFrom = { kind: 'kept', scope: 'src', keep: ['key'], typed: {} }

  test('keeps the saved key for the hosts it was entered for, and holds it back from a new one', async () => {
    const { binding } = await openBinding()
    await addedSource(binding)

    const same = await binding.access({
      connector: tool,
      config: { url: 'http://127.0.0.1:9090' },
      secrets: kept,
    })
    const moved = binding.access({
      connector: tool,
      config: { url: 'http://localhost:8080' },
      secrets: kept,
      confirmedHosts: ['localhost'],
    })

    await expect(moved).rejects.toThrow('now also reaches localhost')
    expect(same.secrets).toEqual({ key: KEY })
  })

  test('is refused a new typed host until the user confirms it', async () => {
    const { binding } = await openBinding()
    await addedSource(binding)
    const replaced: SecretsFrom = { kind: 'kept', scope: 'src', keep: [], typed: { key: 'new-key' } }

    const refused = binding.access({
      connector: tool,
      config: { url: 'http://localhost:8080' },
      secrets: replaced,
    })

    await expect(refused).rejects.toBeInstanceOf(UnconfirmedHosts)
  })

  test('saves a rotation of the kept key to the source, never one of a key typed just now', async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://127.0.0.1:8080' }
    const typed: SecretsFrom = { kind: 'kept', scope: 'src', keep: [], typed: { key: 'typed' } }

    const keeping = await binding.access({ connector: tool, config, secrets: kept })
    await keeping.replaceSecret('key', 'rotated-kept')
    const typing = await binding.access({ connector: tool, config, secrets: typed })
    await typing.replaceSecret('key', 'rotated-typed')

    expect(await secrets.get('src', 'key')).toBe('rotated-kept')
  })
})

describe("saving an edited source's access", () => {
  test('deletes a saved secret it neither keeps nor replaces, one cleared on the form', async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const cleared: SecretsFrom = { kind: 'kept', scope: 'src', keep: [], typed: {} }
    const config = { url: 'http://127.0.0.1:8080' }
    const access = await binding.access({ connector: tool, config, secrets: cleared })

    await binding.save(access, 'src')

    expect(await secrets.get('src', 'key')).toBeNull()
    expect(await binding.confirmedHosts('src')).toEqual(['127.0.0.1'])
  })

  test("is refused under another source's id, before anything is saved there", async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const kept: SecretsFrom = { kind: 'kept', scope: 'src', keep: ['key'], typed: {} }
    const config = { url: 'http://127.0.0.1:8080' }
    const access = await binding.access({ connector: tool, config, secrets: kept })

    await expect(binding.save(access, 'other')).rejects.toThrow('can\'t be saved under "other"')

    expect(await secrets.get('other', 'key')).toBeNull()
    expect(await secrets.get('other', '_hosts')).toBeNull()
  })
})

describe("saving a saved source's access", () => {
  test("is refused under another source's id, before anything is saved there", async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)
    const config = { url: 'http://127.0.0.1:8080' }
    const access = await binding.access({ connector: tool, config, secrets: { kind: 'saved', scope: 'src' } })

    await expect(binding.save(access, 'other')).rejects.toThrow('can\'t be saved under "other"')

    expect(await secrets.get('other', 'key')).toBeNull()
    expect(await secrets.get('other', '_hosts')).toBeNull()
  })
})

describe("a source's secrets outside a run", () => {
  test('say which are saved, stay masked even when the connector is gone, and are deleted with the source', async () => {
    const { binding, secrets } = await openBinding()
    await addedSource(binding)

    expect(await binding.saved('src', tool)).toEqual({ key: true })
    expect(await binding.forMasking('src', tool)).toEqual({ key: KEY })
    expect(await binding.forMasking('src', null)).toEqual({ key: KEY })
    await binding.delete('src', null)
    expect(await secrets.get('src', 'key')).toBeNull()
    expect(await secrets.get('src', '_hosts')).toBeNull()
  })
})
