import { app, safeStorage } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

interface KeyFile {
  version: 1
  encoding: 'safeStorage' | 'plain'
  key: string
}

const keyPath = () => join(app.getPath('userData'), 'secrets-key.json')
export const secretsPath = () => join(app.getPath('userData'), 'secrets.json.enc')

// Electron: safeStorage can't encrypt before the app is ready.
async function canEncrypt() {
  // Electron: on Linux without a keyring this is Chromium's hardcoded password: obfuscation, not protection.
  if (process.platform === 'linux') safeStorage.setUsePlainTextEncryption(true)
  const available = await safeStorage.isAsyncEncryptionAvailable()
  if (!available) {
    console.warn(
      'OS encryption is unavailable: the secrets key is stored unencrypted (readable only by you).',
    )
  }
  return available
}

async function encoded(key: string, encrypt: boolean): Promise<KeyFile> {
  if (encrypt) {
    try {
      return {
        version: 1,
        encoding: 'safeStorage',
        key: (await safeStorage.encryptStringAsync(key)).toString('base64'),
      }
    } catch (error) {
      console.warn('Encrypting the secrets key failed; storing it unencrypted (readable only by you):', error)
    }
  }
  return { version: 1, encoding: 'plain', key }
}

async function writeKey(key: string, encrypt: boolean) {
  const file = await encoded(key, encrypt)
  const path = keyPath()
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(file), { mode: 0o600 })
  renameSync(temp, path)
}

async function readKey(file: KeyFile, encrypt: boolean) {
  if (file.version !== 1) throw new Error(`unknown key file version ${file.version}`)
  if (file.encoding === 'plain') return { key: file.key, rewrite: encrypt }
  const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(Buffer.from(file.key, 'base64'))
  return { key: result, rewrite: shouldReEncrypt }
}

function validKey(key: string) {
  const bytes = Buffer.from(key, 'base64')
  return bytes.length === 32 && bytes.toString('base64') === key
}

function setAside(path: string) {
  if (!existsSync(path)) return
  const aside = `${path}.unreadable-${Date.now()}`
  try {
    renameSync(path, aside)
  } catch {
    rmSync(path, { force: true })
  }
}

export async function secretsKey(): Promise<string> {
  const encrypt = await canEncrypt()
  if (existsSync(keyPath())) {
    try {
      const { key, rewrite } = await readKey(JSON.parse(readFileSync(keyPath(), 'utf8')), encrypt)
      if (!validKey(key)) throw new Error('the key is malformed')
      if (rewrite) await writeKey(key, encrypt)
      return key
    } catch (error) {
      console.error(
        `Can't unlock the saved secrets key (${error instanceof Error ? error.message : error}); saved secrets will need to be entered again.`,
      )
      setAside(keyPath())
    }
  }
  setAside(secretsPath())
  const key = randomBytes(32).toString('base64')
  await writeKey(key, encrypt)
  return key
}
