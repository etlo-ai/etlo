import { afterEach, describe, expect, test } from 'bun:test'
import { createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import {
  deriveAuthSecret,
  deriveWarehouseKey,
  encryptedFileSecrets,
  parseSecretsKey,
  readFirstLine,
  readKeyFile,
  scopedSecrets,
} from './secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import { cleanup, onCleanup, temporaryFolder } from '../testing/harness.ts'

afterEach(cleanup)

function tempDir() {
  return temporaryFolder('etlo-secrets-')
}

async function store(key = randomBytes(32)) {
  const path = join(await tempDir(), 'secrets.json.enc')
  return { path, key, secrets: encryptedFileSecrets(path, key) }
}

describe('encrypted file secrets', () => {
  test('a missing file is an empty store, and nothing is written until a secret is set', async () => {
    const { path, secrets } = await store()
    expect(await secrets.get('github', 'token')).toBeNull()
    await secrets.delete('github', 'token')
    expect(await Bun.file(path).exists()).toBe(false)
  })

  test('set, get and delete round-trip', async () => {
    const { secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    await secrets.set('github', 'other', 'x')
    await secrets.set('agent', 'token', 'sk-ant')
    expect(await secrets.get('github', 'token')).toBe('ghp_123')
    expect(await secrets.get('agent', 'token')).toBe('sk-ant')
    await secrets.set('github', 'token', 'ghp_456')
    expect(await secrets.get('github', 'token')).toBe('ghp_456')
    await secrets.delete('github', 'token')
    expect(await secrets.get('github', 'token')).toBeNull()
    expect(await secrets.get('github', 'other')).toBe('x')
  })

  test('names that look like object internals are just names', async () => {
    const { path, key, secrets } = await store()
    await secrets.set('__proto__', 'constructor', 'a')
    await secrets.set('s', '__proto__', 'b')
    expect(await secrets.get('__proto__', 'constructor')).toBe('a')
    expect(await secrets.get('s', 'toString')).toBeNull()
    const reopened = encryptedFileSecrets(path, key)
    expect(await reopened.get('__proto__', 'constructor')).toBe('a')
    expect(await reopened.get('s', '__proto__')).toBe('b')
    expect(({} as Record<string, unknown>).constructor).toBe(Object)
  })

  test('secrets persist across instances, encrypted and private to the user', async () => {
    const { path, key, secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    await secrets.set('agent', 'token', 'sk-ant')
    await secrets.delete('agent', 'token')

    const reopened = encryptedFileSecrets(path, key)
    expect(await reopened.get('github', 'token')).toBe('ghp_123')
    expect(await reopened.get('agent', 'token')).toBeNull()

    const text = await readFile(path, 'utf8')
    expect(text).not.toContain('ghp_123')
    expect(text).not.toContain('github')
    expect((await stat(path)).mode & 0o777).toBe(0o600)

    await secrets.delete('github', 'token')
    const raw = JSON.parse(await readFile(path, 'utf8')) as { iv: string; tag: string; data: string }
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(raw.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(raw.tag, 'base64'))
    const plain = Buffer.concat([
      decipher.update(Buffer.from(raw.data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
    expect(JSON.parse(plain)).toEqual({})
  })

  test('every write uses a fresh IV', async () => {
    const { path, secrets } = await store()
    await secrets.set('a', 'k', 'one')
    const first = JSON.parse(await readFile(path, 'utf8'))
    await secrets.set('a', 'k', 'two')
    await secrets.set('a', 'k', 'one')
    const third = JSON.parse(await readFile(path, 'utf8'))
    expect(third.iv).not.toBe(first.iv)
    expect(third.data).not.toBe(first.data)
  })

  test('the wrong key fails clearly', async () => {
    const { path, secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    const other = encryptedFileSecrets(path, randomBytes(32))
    await expect(other.get('github', 'token')).rejects.toThrow(/different key or has been modified/)
    const before = await readFile(path, 'utf8')
    await expect(other.set('github', 'token', 'x')).rejects.toThrow(/different key/)
    expect(await readFile(path, 'utf8')).toBe(before)
  })

  test('a tampered file fails clearly', async () => {
    const { path, key, secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    const file = JSON.parse(await readFile(path, 'utf8'))
    const data = Buffer.from(file.data, 'base64')
    data[0]! ^= 1
    await writeFile(path, JSON.stringify({ ...file, data: data.toString('base64') }))
    await expect(encryptedFileSecrets(path, key).get('github', 'token')).rejects.toThrow(/modified/)

    await writeFile(path, 'not json')
    await expect(encryptedFileSecrets(path, key).get('github', 'token')).rejects.toThrow(/corrupt/)
  })

  test('concurrent sets and deletes all land', async () => {
    const { path, key, secrets } = await store()
    await secrets.set('s', 'gone', 'x')
    await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => secrets.set(`s${i % 5}`, `k${i}`, `v${i}`)),
      secrets.delete('s', 'gone'),
    ])
    const reopened = encryptedFileSecrets(path, key)
    for (let i = 0; i < 50; i++) expect(await reopened.get(`s${i % 5}`, `k${i}`)).toBe(`v${i}`)
    expect(await reopened.get('s', 'gone')).toBeNull()
    expect(await readdir(join(path, '..'))).toEqual(['secrets.json.enc'])
  })

  test('a store whose file failed to read reads it again once it is fixed', async () => {
    const { path, key, secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    const good = await readFile(path, 'utf8')
    await writeFile(path, 'not json')
    const broken = encryptedFileSecrets(path, key)
    await expect(broken.get('github', 'token')).rejects.toThrow(/corrupt/)
    await writeFile(path, good)
    expect(await broken.get('github', 'token')).toBe('ghp_123')
  })

  test('a save that fails leaves the secrets as they were', async () => {
    const { path, secrets } = await store()
    await secrets.set('github', 'token', 'ghp_123')
    const dir = join(path, '..')
    await chmod(dir, 0o500)
    onCleanup(() => chmod(dir, 0o700))
    await expect(secrets.set('github', 'token', 'ghp_456')).rejects.toThrow()
    await expect(secrets.delete('github', 'token')).rejects.toThrow()
    expect(await secrets.get('github', 'token')).toBe('ghp_123')
  })

  test('rejects a key of the wrong size', () => {
    expect(() => encryptedFileSecrets('/nowhere', randomBytes(16))).toThrow(/32 bytes/)
  })
})

describe('key handoff', () => {
  test('parses a canonical base64 key and rejects anything else', () => {
    const key = randomBytes(32)
    expect(parseSecretsKey(`${key.toString('base64')}\n`).equals(key)).toBe(true)
    expect(() => parseSecretsKey(`${key.toString('base64')}!`)).toThrow(/base64/)
    expect(() => parseSecretsKey(key.toString('base64url'))).toThrow(/base64/)
    expect(() => encryptedFileSecrets('/nowhere', parseSecretsKey(''))).toThrow(/32 bytes/)
  })

  test('reads the first stdin line, even split across chunks, and leaves the stream open', async () => {
    const input = new PassThrough()
    const line = readFirstLine(input)
    input.write('abc')
    input.write('def\r\nnext')
    expect(await line).toBe('abcdef')
    const ended = once(input, 'end')
    input.end()
    await ended
  })

  test('fails if stdin closes or nothing arrives', async () => {
    const closed = new PassThrough()
    const line = readFirstLine(closed)
    closed.end('partial')
    await expect(line).rejects.toThrow(/closed before the secrets key/)
    await expect(readFirstLine(new PassThrough(), 20)).rejects.toThrow(/Timed out/)
  })
})

describe('the key file', () => {
  test('is created owner-only with a fresh key, then read back', async () => {
    const dir = await tempDir()
    const path = join(dir, 'keys', 'secrets.key')
    const first = await readKeyFile(path)
    expect(first.created).toBe(true)
    expect(first.key.length).toBe(32)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(join(dir, 'keys'))).mode & 0o777).toBe(0o700)
    expect(parseSecretsKey(await readFile(path, 'utf8'))).toEqual(first.key)

    const again = await readKeyFile(path)
    expect(again.created).toBe(false)
    expect(again.key).toEqual(first.key)
    expect(await readdir(join(dir, 'keys'))).toEqual(['secrets.key'])
  })

  test('two engines racing on an empty data dir end with the same key', async () => {
    const dir = await tempDir()
    const path = join(dir, 'keys', 'secrets.key')
    const [first, second] = await Promise.all([readKeyFile(path), readKeyFile(path)])
    expect(first.key).toEqual(second.key)
    expect([first.created, second.created].filter(Boolean)).toHaveLength(1)
    expect(parseSecretsKey(await readFile(path, 'utf8'))).toEqual(first.key)
    expect(await readdir(join(dir, 'keys'))).toEqual(['secrets.key'])
  })

  test('refuses a file others can read, saying what to run', async () => {
    const dir = await tempDir()
    const path = join(dir, 'secrets.key')
    await readKeyFile(path)
    await chmod(path, 0o644)
    await expect(readKeyFile(path)).rejects.toThrow(`chmod 600 ${path}`)
    await chmod(path, 0o600)
    expect((await readKeyFile(path)).created).toBe(false)
  })

  test('refuses a key of the wrong shape', async () => {
    const dir = await tempDir()
    const path = join(dir, 'secrets.key')
    await writeFile(path, `${randomBytes(16).toString('base64')}\n`, { mode: 0o600 })
    await expect(readKeyFile(path)).rejects.toThrow('32 bytes')
    await writeFile(path, 'not base64!\n', { mode: 0o600 })
    await expect(readKeyFile(path)).rejects.toThrow('base64')
  })

  test('rethrows non-ENOENT stat errors and non-EEXIST write errors without recursing', async () => {
    const dir = await tempDir()
    const blocker = join(dir, 'not-a-dir')
    await writeFile(blocker, 'x')
    await expect(readKeyFile(join(blocker, 'secrets.key'))).rejects.toThrow(/ENOTDIR/)

    const readOnlyDir = join(dir, 'readonly')
    await readKeyFile(join(readOnlyDir, 'seed.key'))
    await chmod(readOnlyDir, 0o500)
    onCleanup(() => chmod(readOnlyDir, 0o700))
    await expect(readKeyFile(join(readOnlyDir, 'second.key'))).rejects.toThrow(/EACCES|EPERM/)
  })
})

describe('scoped secrets', () => {
  test('keep one store apart per workspace, leaving the default workspace unprefixed', async () => {
    const shared = memorySecrets()
    const team = scopedSecrets(shared, 'team')
    await shared.set('hubspot', 'token', 'local-token')
    await team.set('hubspot', 'token', 'team-token')
    expect(await shared.get('hubspot', 'token')).toBe('local-token')
    expect(await team.get('hubspot', 'token')).toBe('team-token')
    expect(await shared.get('team/hubspot', 'token')).toBe('team-token')
    await team.delete('hubspot', 'token')
    expect(await team.get('hubspot', 'token')).toBeNull()
    expect(await shared.get('hubspot', 'token')).toBe('local-token')
  })
})

describe('the warehouse key', () => {
  test('is derived deterministically, 32 bytes, and is not the secrets key', () => {
    const secretsKey = randomBytes(32)
    const derived = deriveWarehouseKey(secretsKey)
    expect(deriveWarehouseKey(Buffer.from(secretsKey))).toBe(derived)
    expect(Buffer.from(derived, 'base64')).toHaveLength(32)
    expect(derived).not.toBe(secretsKey.toString('base64'))
    expect(deriveWarehouseKey(randomBytes(32))).not.toBe(derived)
    expect(() => deriveWarehouseKey(randomBytes(16))).toThrow('32 bytes')
  })

  test('is a fixed function of the secrets key, written out rather than recomputed, since a changed derivation would lock every existing warehouse', () => {
    const pinned = '42j+DbEoinHMY7SIttutQ31OjuF1MpDbH/eo9LvC3QA='
    expect(deriveWarehouseKey(Buffer.alloc(32, 7))).toBe(pinned)
    const recomputed = hkdfSync('sha256', Buffer.alloc(32, 7), Buffer.alloc(0), 'warehouse', 32)
    expect(Buffer.from(recomputed).toString('base64')).toBe(pinned)
  })
})

describe('the auth secret', () => {
  test('is derived deterministically with HKDF info "auth", distinct from the raw and warehouse keys, and rejects wrong key sizes', () => {
    const secretsKey = Buffer.alloc(32, 7)
    const derived = deriveAuthSecret(secretsKey)
    expect(deriveAuthSecret(Buffer.from(secretsKey))).toBe(derived)
    expect(Buffer.from(derived, 'base64')).toHaveLength(32)
    expect(derived).not.toBe(secretsKey.toString('base64'))
    expect(derived).not.toBe(deriveWarehouseKey(secretsKey))
    expect(deriveAuthSecret(randomBytes(32))).not.toBe(derived)
    expect(() => deriveAuthSecret(randomBytes(16))).toThrow('32 bytes')

    const recomputed = hkdfSync('sha256', secretsKey, Buffer.alloc(0), 'auth', 32)
    expect(derived).toBe(Buffer.from(recomputed).toString('base64'))
  })
})
