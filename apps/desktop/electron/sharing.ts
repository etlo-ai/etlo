import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

export type SharingScope = 'tailnet' | 'lan'

export interface SharingRequest {
  enabled: boolean
  scope?: SharingScope
}

export interface SharingState {
  enabled: boolean
  scope?: SharingScope
  urls: string[]
  encrypted: boolean
}

export interface SharingPreference {
  enabled: boolean
  scope?: SharingScope
}

interface SharingFile {
  version: 1
  enabled: boolean
  scope?: SharingScope
}

export function sharePort() {
  const fromEnv = Number(process.env.ETLO_SHARE_PORT)
  return Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536 ? fromEnv : 4323
}

const isScope = (value: unknown): value is SharingScope => value === 'tailnet' || value === 'lan'

export function readSharingPreference(path: string): SharingPreference {
  if (!existsSync(path)) return { enabled: false }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SharingFile>
    const enabled = parsed.version === 1 && parsed.enabled === true && isScope(parsed.scope)
    if (!enabled) return { enabled: false }
    return { enabled: true, scope: parsed.scope }
  } catch (error) {
    console.error(`Ignoring ${path} (${(error as Error).message}); sharing stays off.`)
    return { enabled: false }
  }
}

export function writeSharingPreference(path: string, preference: SharingPreference) {
  const file: SharingFile = { version: 1, enabled: preference.enabled }
  if (preference.enabled && preference.scope) file.scope = preference.scope
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(file))
  renameSync(temp, path)
}

type Interfaces = ReturnType<typeof networkInterfaces>

export function lanAddresses(interfaces: Interfaces = networkInterfaces()) {
  const addresses: string[] = []
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      if (entry.family !== 'IPv4') continue
      if (entry.address.startsWith('169.254.')) continue
      if (!addresses.includes(entry.address)) addresses.push(entry.address)
    }
  }
  return addresses
}

export function shareUrls(names: string[], port: number) {
  const urls = names.map((name) => `http://${name}:${port}`)
  return [...new Set(urls)]
}
