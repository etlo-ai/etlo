import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'

export interface TailscalePeer {
  name: string
  dnsName: string
  ip: string
  online: boolean
}

export interface TailscaleStatus {
  installed: boolean
  self?: { dnsName: string; ip: string }
  peers: TailscalePeer[]
}

interface StatusJson {
  BackendState?: string
  Self?: NodeJson
  Peer?: Record<string, NodeJson>
}

interface NodeJson {
  HostName?: string
  DNSName?: string
  TailscaleIPs?: string[]
  Online?: boolean
}

const CACHE_MS = 10_000
const COMMAND_TIMEOUT_MS = 5_000
export const QUICK_TIMEOUT_MS = 1_000

// Tailscale: on macOS the app's own executable doubles as the CLI; /usr/local/bin/tailscale is a wrapper
// that execs it.
export const APP_BUNDLE_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

// macOS: an app launched from Finder has PATH /usr/bin:/bin:/usr/sbin:/sbin, so the CLI is looked for where
// Tailscale's installers put it.
const CANDIDATES: Record<string, string[]> = {
  darwin: [APP_BUNDLE_BINARY, '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale'],
  linux: ['/usr/bin/tailscale', '/usr/local/bin/tailscale'],
  win32: ['C:\\Program Files\\Tailscale\\tailscale.exe'],
}

export function tailscaleBinary(platform = process.platform) {
  const candidates = CANDIDATES[platform] ?? []
  return candidates.find((path) => existsSync(path)) ?? 'tailscale'
}

function ipv4Of(node: NodeJson) {
  return node.TailscaleIPs?.find((ip) => !ip.includes(':'))
}

const dnsNameOf = (node: NodeJson) => node.DNSName?.replace(/\.$/, '') || undefined

export function parseTailscaleStatus(json: string): TailscaleStatus {
  const status = JSON.parse(json) as StatusJson
  const running = status.BackendState === 'Running'
  const selfIp = status.Self ? ipv4Of(status.Self) : undefined
  const self =
    running && status.Self && selfIp ? { dnsName: dnsNameOf(status.Self) ?? selfIp, ip: selfIp } : undefined
  const peers: TailscalePeer[] = []
  for (const node of Object.values(status.Peer ?? {})) {
    const ip = ipv4Of(node)
    if (!ip) continue
    peers.push({
      name: node.HostName || dnsNameOf(node) || ip,
      dnsName: dnsNameOf(node) ?? ip,
      ip,
      online: node.Online === true,
    })
  }
  peers.sort((a, b) => a.name.localeCompare(b.name))
  return { installed: true, self, peers }
}

function runStatus(binary: string, timeout: number) {
  return new Promise<string>((resolve, reject) => {
    execFile(binary, ['status', '--json'], { timeout }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export function needsRunningApp(binary: string, platform = process.platform) {
  return platform === 'darwin' && binary === APP_BUNDLE_BINARY
}

function appRunning(timeout: number) {
  return new Promise<boolean>((resolve) => {
    execFile('pgrep', ['-x', 'Tailscale'], { timeout }, (error) => resolve(!error))
  })
}

async function readStatus(binary: string, timeout: number): Promise<TailscaleStatus> {
  if (needsRunningApp(binary)) {
    const running = await appRunning(timeout)
    if (!running) return { installed: true, peers: [] }
  }
  const json = await runStatus(binary, timeout)
  return parseTailscaleStatus(json)
}

export function statusFromFailure(error: unknown): TailscaleStatus {
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ENOENT') return { installed: false, peers: [] }
  return { installed: true, peers: [] }
}

let cached: { at: number; status: Promise<TailscaleStatus> } | undefined

export function tailscaleStatus(options: { timeoutMs?: number } = {}) {
  const now = Date.now()
  if (cached && now - cached.at < CACHE_MS) return cached.status
  const timeout = options.timeoutMs ?? COMMAND_TIMEOUT_MS
  const status = readStatus(tailscaleBinary(), timeout).catch((error: unknown) => {
    console.warn(`Tailscale is not available: ${(error as Error).message}`)
    return statusFromFailure(error)
  })
  if (timeout >= COMMAND_TIMEOUT_MS) cached = { at: now, status }
  return status
}
