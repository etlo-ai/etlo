type HostKind = 'fixed' | 'subdomain' | 'typed'

interface HttpHost {
  host: string
  kind: HostKind
}

export interface DialHost extends HttpHost {
  port: number
}

export type HostRule = HttpHost | DialHost

export const dialed = (allowed: HostRule): allowed is DialHost => 'port' in allowed

export const addressName = (host: string, port: number) =>
  `${host.includes(':') ? `[${host}]` : host}:${port}`

export const hostName = (allowed: HostRule) =>
  dialed(allowed) ? addressName(allowed.host, allowed.port) : allowed.host

export const hostNames = (hosts: HostRule[]) => hosts.map(hostName)

export function normalizeHost(hostname: string) {
  return hostname
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.+$/, '')
}

export function hostAllowed(allowed: HostRule[], hostname: string) {
  const host = normalizeHost(hostname)
  return allowed.some((entry) => {
    if (dialed(entry)) return false
    return entry.kind === 'fixed'
      ? host === entry.host || host.endsWith(`.${entry.host}`)
      : host === entry.host
  })
}
