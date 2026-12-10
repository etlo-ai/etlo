import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const APP_SECRET_SCOPE = '_app'

export interface SecretStore {
  get(sourceId: string, key: string): Promise<string | null>
  set(sourceId: string, key: string, value: string): Promise<void>
  delete(sourceId: string, key: string): Promise<void>
}

const SERVICE = 'etlo'

export function keychainSecrets(): SecretStore {
  return {
    get: (sourceId, key) => Bun.secrets.get({ service: SERVICE, name: `${sourceId}/${key}` }),
    set: (sourceId, key, value) => Bun.secrets.set({ service: SERVICE, name: `${sourceId}/${key}`, value }),
    delete: async (sourceId, key) => {
      await Bun.secrets.delete({ service: SERVICE, name: `${sourceId}/${key}` })
    },
  }
}

export function scopedSecrets(store: SecretStore, workspaceId: string): SecretStore {
  const scoped = (sourceId: string) => `${workspaceId}/${sourceId}`
  return {
    get: (sourceId, key) => store.get(scoped(sourceId), key),
    set: (sourceId, key, value) => store.set(scoped(sourceId), key, value),
    delete: (sourceId, key) => store.delete(scoped(sourceId), key),
  }
}

const KEY_BYTES = 32
const IV_BYTES = 12

type Secrets = Map<string, Map<string, string>>

interface SecretsFile {
  version: 1
  iv: string
  tag: string
  data: string
}

export function parseSecretsKey(text: string): Buffer {
  const trimmed = text.trim()
  const key = Buffer.from(trimmed, 'base64')
  if (key.toString('base64') !== trimmed) throw new Error('The secrets key must be base64-encoded')
  return key
}

export function deriveWarehouseKey(secretsKey: Buffer) {
  if (secretsKey.length !== KEY_BYTES) throw new Error(`The secrets key must be ${KEY_BYTES} bytes`)
  const derived = hkdfSync('sha256', secretsKey, Buffer.alloc(0), 'warehouse', KEY_BYTES)
  return Buffer.from(derived).toString('base64')
}

export function deriveAuthSecret(secretsKey: Buffer) {
  if (secretsKey.length !== KEY_BYTES) throw new Error(`The secrets key must be ${KEY_BYTES} bytes`)
  const derived = hkdfSync('sha256', secretsKey, Buffer.alloc(0), 'auth', KEY_BYTES)
  return Buffer.from(derived).toString('base64')
}

export function readFirstLine(input: NodeJS.ReadableStream, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const done = (error: Error | null, line = '') => {
      clearTimeout(timer)
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', onError)
      if (error) reject(error)
      else resolve(line)
    }
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString()
      const newline = buffer.indexOf('\n')
      if (newline >= 0) done(null, buffer.slice(0, newline).replace(/\r$/, ''))
    }
    const onEnd = () => done(new Error('stdin closed before the secrets key arrived'))
    const onError = (error: Error) => done(error)
    const timer = setTimeout(
      () => done(new Error('Timed out waiting for the secrets key on stdin')),
      timeoutMs,
    )
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('error', onError)
    input.resume()
  })
}

function errorCode(error: unknown) {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  return typeof error.code === 'string' ? error.code : undefined
}

export async function readKeyFile(path: string): Promise<{ key: Buffer; created: boolean }> {
  let mode: number
  try {
    mode = (await stat(path)).mode
  } catch (error: unknown) {
    if (errorCode(error) !== 'ENOENT') throw error
    const key = await createKeyFile(path)
    if (key === null) return readKeyFile(path)
    return { key, created: true }
  }
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `The secrets key file ${path} is readable by others (mode ${(mode & 0o777).toString(8)}). Run: chmod 600 ${path}`,
    )
  }
  const key = parseSecretsKey(await readFile(path, 'utf8'))
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `The secrets key in ${path} must be ${KEY_BYTES} bytes of base64; move the file away to start over`,
    )
  }
  return { key, created: false }
}

async function createKeyFile(path: string) {
  const key = randomBytes(KEY_BYTES)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  try {
    await writeFile(path, `${key.toString('base64')}\n`, { flag: 'wx', mode: 0o600 })
  } catch (error: unknown) {
    if (errorCode(error) === 'EEXIST') return null
    throw error
  }
  return key
}

function toJson(secrets: Secrets) {
  return Object.fromEntries([...secrets].map(([scope, values]) => [scope, Object.fromEntries(values)]))
}

function fromJson(json: Record<string, Record<string, string>>): Secrets {
  return new Map(Object.entries(json).map(([scope, values]) => [scope, new Map(Object.entries(values))]))
}

function encrypt(key: Buffer, secrets: Secrets): SecretsFile {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(toJson(secrets)), 'utf8'), cipher.final()])
  return {
    version: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  }
}

function decrypt(key: Buffer, path: string, text: string): Secrets {
  const unreadable = (why: string) =>
    new Error(
      `Can't read the saved secrets in ${path}: ${why}. Move the file away and re-enter your keys to start over.`,
    )
  let file: SecretsFile
  try {
    file = JSON.parse(text)
  } catch {
    throw unreadable('the file is corrupt')
  }
  if (file?.version !== 1) throw unreadable('unknown file format')
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(file.tag, 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()])
    return fromJson(JSON.parse(plain.toString('utf8')))
  } catch {
    throw unreadable('it was encrypted with a different key or has been modified')
  }
}

export function encryptedFileSecrets(path: string, key: Buffer): SecretStore {
  if (key.length !== KEY_BYTES) throw new Error(`The secrets key must be ${KEY_BYTES} bytes`)
  let loaded: Promise<Secrets> | undefined
  let queue: Promise<unknown> = Promise.resolve()

  async function read(): Promise<Secrets> {
    try {
      return decrypt(key, path, await readFile(path, 'utf8'))
    } catch (error: unknown) {
      if (errorCode(error) === 'ENOENT') return new Map()
      loaded = undefined
      throw error
    }
  }
  const load = () => (loaded ??= read())

  async function save(secrets: Secrets) {
    await mkdir(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(temp, JSON.stringify(encrypt(key, secrets)), { mode: 0o600 })
      await rename(temp, path)
    } catch (error: unknown) {
      await rm(temp, { force: true })
      throw error
    }
  }

  function update(change: (secrets: Secrets) => boolean): Promise<void> {
    const next = queue.then(async () => {
      const current = await load()
      const copy: Secrets = new Map([...current].map(([scope, values]) => [scope, new Map(values)]))
      if (!change(copy)) return
      await save(copy)
      loaded = Promise.resolve(copy)
    })
    queue = next.catch(() => {})
    return next
  }

  return {
    get: async (sourceId, key) => (await load()).get(sourceId)?.get(key) ?? null,
    set: (sourceId, key, value) =>
      update((secrets) => {
        const values = secrets.get(sourceId) ?? new Map<string, string>()
        if (values.get(key) === value) return false
        secrets.set(sourceId, values.set(key, value))
        return true
      }),
    delete: (sourceId, key) =>
      update((secrets) => {
        const values = secrets.get(sourceId)
        if (!values?.delete(key)) return false
        if (values.size === 0) secrets.delete(sourceId)
        return true
      }),
  }
}
