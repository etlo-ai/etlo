import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

export interface Connection {
  url: string
  name: string
  lastUsed: string
}

interface ConnectionsFile {
  version: 1
  connections: Connection[]
}

export function normalizeConnectionUrl(input: string) {
  const text = input.trim()
  const withScheme = text.includes('://') ? text : `http://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error(
      `"${text}" is not an address. Give the engine's address, like http://mac-mini.tail1234.ts.net:4323`,
    )
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`The address must start with http:// or https:// (got ${url.protocol}//)`)
  }
  if (url.username || url.password) throw new Error('The address must not contain a user name or password')
  url.hostname = url.hostname.toLowerCase()
  url.search = ''
  url.hash = ''
  return url.href.replace(/\/+$/, '')
}

export class ConnectionStore {
  constructor(private readonly path: string) {}

  list() {
    const { connections } = this.read()
    return [...connections].sort((a, b) => b.lastUsed.localeCompare(a.lastUsed))
  }

  add(input: string) {
    const url = normalizeConnectionUrl(input)
    const file = this.read()
    const now = new Date().toISOString()
    const existing = file.connections.find((connection) => connection.url === url)
    if (existing) {
      existing.lastUsed = now
    } else {
      file.connections.push({ url, name: new URL(url).hostname, lastUsed: now })
    }
    this.write(file)
    return url
  }

  remove(input: string) {
    const url = normalizeConnectionUrl(input)
    const file = this.read()
    file.connections = file.connections.filter((connection) => connection.url !== url)
    this.write(file)
  }

  private read(): ConnectionsFile {
    if (!existsSync(this.path)) return { version: 1, connections: [] }
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as Partial<ConnectionsFile>
      if (parsed.version !== 1 || !Array.isArray(parsed.connections)) throw new Error('unexpected shape')
      return { version: 1, connections: parsed.connections.filter(validConnection) }
    } catch (error) {
      console.error(`Ignoring ${this.path} (${(error as Error).message}); connections start empty.`)
      return { version: 1, connections: [] }
    }
  }

  private write(file: ConnectionsFile) {
    const temp = `${this.path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(file, null, 2))
    renameSync(temp, this.path)
  }
}

function validConnection(value: unknown): value is Connection {
  if (typeof value !== 'object' || value === null) return false
  const { url, name, lastUsed } = value as Record<string, unknown>
  return typeof url === 'string' && typeof name === 'string' && typeof lastUsed === 'string'
}
