import type Bonjour from 'bonjour-service'
import type { Browser, Service } from 'bonjour-service'
import { spawn, type ChildProcess } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import { hostname } from 'node:os'
import type { EngineLog } from './engine-log'
import { lanAddresses } from './sharing'

export interface DiscoveredEngine {
  name: string
  host: string
  port: number
  url: string
  version?: string
}

export interface ServiceRecord {
  name: string
  host: string
  port: number
  addresses?: string[]
  txt?: Record<string, unknown>
}

export interface SelfRecord {
  host: string
  addresses: string[]
}

export interface DiscoveryOptions {
  version: string
  log: EngineLog
}

interface AnnouncementTxt {
  v: string
  auth: 'session'
  path: string
}

interface Advertiser {
  port: number
  stop: () => Promise<void>
}

const SERVICE_TYPE = 'etlo'
// mDNS: a responder to a query for a shared record, as a service type's PTR is, waits 20–120 ms at random before
// it answers, and 400–500 ms when the query was truncated (RFC 6762 §6).
const FIRST_BROWSE_MS = 2_000
const DNS_SD_PATH = '/usr/bin/dns-sd'
const DNS_SD_STOP_MS = 500
const FALLBACK_NAME = 'Etlo engine'
const FALLBACK_HOST = 'etlo.local'

export function selfIdentity(osHostName = hostname()) {
  const [label] = osHostName.split('.')
  if (!label) return { name: FALLBACK_NAME, host: FALLBACK_HOST }
  return { name: label, host: `${label}.local` }
}

export function bonjourAdvertiseHost(osHostName = hostname()) {
  const [label] = osHostName.split('.')
  if (!label) return FALLBACK_HOST
  return `${label}-etlo.local`
}

export function dnsSdRegisterArgs(name: string, port: number, version: string): string[] {
  return [
    '-R',
    name,
    `_${SERVICE_TYPE}._tcp`,
    'local',
    String(port),
    `v=${version}`,
    'auth=session',
    'path=/',
  ]
}

const isIPv4 = (address: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(address)

function localName(host: string) {
  const trimmed = host.replace(/\.$/, '')
  return trimmed.toLowerCase().endsWith('.local') ? trimmed : undefined
}

export function announcedVersion(txt: Record<string, unknown> | undefined) {
  const value = txt?.v
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function announcedBySelf(record: ServiceRecord, self: SelfRecord) {
  const name = localName(record.host)?.toLowerCase()
  const selfHost = self.host.toLowerCase()
  const selfAlias = bonjourAdvertiseHost(self.host).toLowerCase()
  if (name && (name === selfHost || name === selfAlias)) return true
  const addresses = record.addresses ?? []
  return addresses.some((address) => self.addresses.includes(address))
}

export function toDiscoveredEngine(record: ServiceRecord): DiscoveredEngine | undefined {
  const host = localName(record.host) ?? record.addresses?.find(isIPv4)
  if (!host) return undefined
  if (!Number.isInteger(record.port) || record.port <= 0 || record.port > 65535) return undefined
  const engine: DiscoveredEngine = {
    name: record.name,
    host,
    port: record.port,
    url: `http://${host}:${record.port}`,
  }
  const version = announcedVersion(record.txt)
  if (version) engine.version = version
  return engine
}

export function discoveredEngines(records: ServiceRecord[], self: SelfRecord) {
  const byAddress = new Map<string, DiscoveredEngine>()
  for (const record of records) {
    if (announcedBySelf(record, self)) continue
    const engine = toDiscoveredEngine(record)
    if (!engine) continue
    const key = `${engine.host.toLowerCase()}:${engine.port}`
    if (!byAddress.has(key)) byAddress.set(key, engine)
  }
  const engines = [...byAddress.values()]
  engines.sort((a, b) => a.name.localeCompare(b.name))
  return engines
}

function stopChildProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.killed) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve()
    }, DNS_SD_STOP_MS)
    timer.unref()
    child.once('exit', finish)
    child.once('error', finish)
    child.kill()
  })
}

function stopBonjourService(service: Service, onWarn: (message: string) => void): Promise<void> {
  return new Promise<void>((resolve) => {
    try {
      // bonjour-service: stop sends the service's records again with TTL 0, a goodbye that makes other machines
      // drop it at once rather than at its TTL, and calls back once that is sent.
      service.stop(() => resolve())
    } catch (error) {
      onWarn(`Could not withdraw the LAN announcement: ${(error as Error).message}`)
      resolve()
    }
  })
}

export class Discovery {
  private responder: Bonjour | undefined
  private openingResponder: Promise<Bonjour | undefined> | undefined
  private advertiser: Advertiser | undefined
  private advertiseSeq = 0
  private closed = false
  private browser: Browser | undefined
  private firstBrowse: Promise<void> | undefined
  private readonly listeners = new Set<(engines: DiscoveredEngine[]) => void>()

  constructor(private readonly options: DiscoveryOptions) {}

  advertise(port: number) {
    if (this.closed || this.advertiser?.port === port) return
    const seq = ++this.advertiseSeq
    void this.stopAdvertising()
    if (process.platform === 'darwin') {
      this.advertiseWithDnsSd(port)
      return
    }
    void this.advertiseWithBonjour(port, seq)
  }

  stopAdvertising() {
    this.advertiseSeq++
    const advertiser = this.advertiser
    if (!advertiser) return Promise.resolve()
    this.advertiser = undefined
    return advertiser.stop()
  }

  async list(): Promise<DiscoveredEngine[]> {
    const browser = await this.browse()
    if (!browser) return []
    if (!this.firstBrowse) this.firstBrowse = new Promise((resolve) => setTimeout(resolve, FIRST_BROWSE_MS))
    await this.firstBrowse
    browser.update()
    return this.snapshot()
  }

  onChanged(listener: (engines: DiscoveredEngine[]) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  async close() {
    this.closed = true
    await this.stopAdvertising()
    this.browser?.stop()
    this.browser = undefined
    this.responder?.destroy()
    this.responder = undefined
  }

  private advertiseWithDnsSd(port: number) {
    const { name } = selfIdentity()
    // macOS: register with mDNSResponder via dns-sd instead of bonjour-service so we never broadcast
    // competing A/AAAA records for the OS's own .local hostname (which triggers hostname renaming alerts).
    const args = dnsSdRegisterArgs(name, port, this.options.version)
    try {
      const child = spawn(DNS_SD_PATH, args, { stdio: 'ignore' })
      child.on('error', (error: Error) =>
        this.warn(`Could not announce the shared engine on the LAN: ${error.message}`),
      )
      this.advertiser = { port, stop: () => stopChildProcess(child) }
    } catch (error) {
      this.warn(`Could not announce the shared engine on the LAN: ${(error as Error).message}`)
    }
  }

  private async advertiseWithBonjour(port: number, seq: number) {
    const responder = await this.open()
    if (!responder || this.closed || this.advertiseSeq !== seq) return
    const { name } = selfIdentity()
    const host = bonjourAdvertiseHost()
    const txt: AnnouncementTxt = { v: this.options.version, auth: 'session', path: '/' }
    try {
      const service = responder.publish({ name, type: SERVICE_TYPE, port, host, txt })
      this.advertiser = { port, stop: () => stopBonjourService(service, (msg) => this.warn(msg)) }
    } catch (error) {
      this.warn(`Could not announce the shared engine on the LAN: ${(error as Error).message}`)
    }
  }

  private warn(message: string) {
    this.options.log.note('warn', message)
  }

  private async open() {
    if (this.responder) return this.responder
    if (this.closed) return undefined
    this.openingResponder ??= import('bonjour-service')
      .then(({ default: BonjourCtor }) => {
        if (this.closed) return undefined
        const responder = new BonjourCtor(undefined, (error: Error) => this.warn(`mDNS: ${error.message}`))
        // bonjour-service: it adds no 'error' listener to its multicast-dns socket, which emits one when port 5353 is
        // refused or taken, and `server` is private in its types.
        // oxlint-disable-next-line etlo/no-double-cast -- bonjour-service hides server.mdns off its public types
        const { mdns } = (responder as unknown as { server: { mdns: EventEmitter } }).server
        mdns.on('error', (error: Error) => this.warn(`mDNS socket: ${error.message}`))
        this.responder = responder
        return responder
      })
      .catch((error: unknown) => {
        this.openingResponder = undefined
        this.warn(`LAN discovery is off: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })
    return this.openingResponder
  }

  private async browse() {
    if (this.browser) return this.browser
    const responder = await this.open()
    if (!responder || this.closed) return undefined
    if (this.browser) return this.browser
    try {
      const browser = responder.find({ type: SERVICE_TYPE })
      const changed = () => this.notify()
      browser.on('up', changed)
      browser.on('down', changed)
      browser.on('srv-update', changed)
      browser.on('txt-update', changed)
      this.browser = browser
      return browser
    } catch (error) {
      this.warn(`Could not browse the LAN for engines: ${(error as Error).message}`)
      return undefined
    }
  }

  private snapshot() {
    const records = this.browser?.services ?? []
    return discoveredEngines(records, { host: selfIdentity().host, addresses: lanAddresses() })
  }

  private notify() {
    const engines = this.snapshot()
    for (const listener of this.listeners) listener(engines)
  }
}
