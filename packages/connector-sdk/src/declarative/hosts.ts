import { getDomain } from 'tldts'
import { Template } from './expressions.ts'
import { hostAllowed, hostNames, normalizeHost, type HostRule } from './host-rules.ts'

export { hostAllowed, hostNames, type HostRule }

export type HostShape =
  | { kind: 'fixed'; host: string }
  | { kind: 'subdomain'; template: Template; domain: string }
  | { kind: 'typed'; template: Template }

const HOLE = '\0'

const REGEX_REFUSED =
  "a host template can't run a regex (a /regex/, $eval or $parseTime): hosts are resolved in the engine, outside " +
  "the connector's process, where one that backtracks without end would hold up every sync; build the host with " +
  "text functions, e.g. $substringAfter(config.url, '://')"

const FIXED_HOST_WITH_PORT = /^(\[[^\]]*\]|[^:[\]/\s?#]+):\d+$/
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i
const NOT_A_HOST = (entry: string) => ({
  error: `"${entry}" isn't a host: write a host name or IP address alone, e.g. api.example.com`,
})

function isPlainHostUrl(url: URL | null): boolean {
  if (url === null) return false
  return !url.port && !url.username && !url.password && url.hostname !== ''
}

function suggestedHost(url: URL | null): string | null {
  if (url === null || url.username || url.password || !url.hostname) return null
  return url.hostname
}

function isValidFixedHost(text: string): boolean {
  if (/^\[[^\]]+\]$/.test(text)) return isPlainHostUrl(parsed(`http://${text}`))
  if (text.includes(':')) return !/[/?#@\\\s[\]]/.test(text) && parsed(`http://[${text}]`) !== null
  return isPlainHostUrl(bareHost(text))
}

function fixedHostShape(entry: string): HostShape | { error: string } {
  const text = entry.trim()
  if (text === '') return NOT_A_HOST(entry)
  if (SCHEME_PREFIX.test(text)) {
    const host = suggestedHost(parsed(text))
    return host
      ? { error: `"${entry}" is a URL, not a host: write the host name alone, as "${host}"` }
      : NOT_A_HOST(entry)
  }
  const withPort = FIXED_HOST_WITH_PORT.exec(text)?.[1]
  if (withPort !== undefined && isValidFixedHost(withPort)) {
    return {
      error:
        `"${entry}" names a port, which a host in hosts can't: a host is allowed on every port, so write it ` +
        `without one, as "${withPort}"`,
    }
  }
  if (isValidFixedHost(text)) return { kind: 'fixed', host: normalizeHost(text) }
  const host = /\s/.test(text) ? null : suggestedHost(parsed(`http://${text}`))
  return host
    ? { error: `"${entry}" isn't a bare host: write the host name alone, as "${host}"` }
    : NOT_A_HOST(entry)
}

export function hostShape(entry: string): HostShape | { error: string } {
  const template = Template.parse(entry)
  if ('error' in template) return template
  if (template.runsRegex()) return { error: REGEX_REFUSED }
  const shape = template.withExpressionsAs(HOLE)
  if (!shape.includes(HOLE)) return fixedHostShape(entry)
  const labels = shape.split('.')
  const fixed = labels.slice(labels.findLastIndex((label) => label.includes(HOLE)) + 1)
  const domain = fixed.join('.').toLowerCase()
  if (ownedDomain(domain)) return { kind: 'subdomain', template, domain }
  return { kind: 'typed', template }
}

const ownedDomain = (domain: string) => getDomain(domain, { allowPrivateDomains: true }) !== null

function hostOf(value: string) {
  const text = value.trim().replace(/\/$/, '')
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? parsed(text) : bareHost(text)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  if (url.username || url.password || !url.hostname) return null
  return normalizeHost(url.hostname)
}

function bareHost(text: string) {
  if (/[/?#@\\\s]/.test(text)) return null
  return parsed(`http://${text}`)
}

function parsed(text: string) {
  try {
    return new URL(text)
  } catch {
    return null
  }
}

const HOST_AND_PORT = new RegExp(`^[^:]*:${HOLE}$`)

const givesPort = (template: Template) => HOST_AND_PORT.test(template.withExpressionsAs(HOLE))

const MAX_PORT = 65_535

function addressOf(value: string) {
  const text = value.trim()
  const colon = text.lastIndexOf(':')
  const digits = text.slice(colon + 1)
  const port = Number(digits)
  if (colon < 0 || !/^\d+$/.test(digits) || port < 1 || port > MAX_PORT) return null
  const host = text.slice(0, colon).replace(/^\[(.*)\]$/, '$1')
  if (host.includes(':')) return parsed(`http://[${host}]`) ? { host: normalizeHost(host), port } : null
  const url = bareHost(host)
  if (!url || url.port || url.username || url.password || !url.hostname) return null
  return { host: normalizeHost(url.hostname), port }
}

async function hostLeftOut(template: Template, config: Record<string, unknown>, named: string) {
  const host = Template.parse(template.text.slice(0, template.text.lastIndexOf('{{')).replace(/:\s*$/, ''))
  if ('error' in host) return false
  const value = await host.optionalText({ config, secrets: {}, partition: {} }, named)
  return value === undefined || value.trim() === ''
}

async function resolveAddress(template: Template, config: Record<string, unknown>, named: string) {
  if (await hostLeftOut(template, config, named)) return null
  const value = await template.render({ config, secrets: {}, partition: {} }, named)
  const address = addressOf(value)
  if (!address) {
    throw new Error(
      `${named}: "${value}" isn't a host and port; enter the host name alone in its setting and the port ` +
        'in the other, e.g. db.example.com and 5432',
    )
  }
  return { ...address, kind: 'typed' as const }
}

async function resolveEntry(
  shape: HostShape,
  config: Record<string, unknown>,
  where: string,
): Promise<HostRule | null> {
  if (shape.kind === 'fixed') return { host: shape.host, kind: shape.kind }
  const named = `${where} (${shape.template.text})`
  if (shape.kind === 'typed' && givesPort(shape.template)) {
    return resolveAddress(shape.template, config, named)
  }
  const value = await shape.template.render({ config, secrets: {}, partition: {} }, named)
  const host = hostOf(value)
  if (!host) {
    throw new Error(`${named}: "${value}" isn't a host; enter the address, e.g. tool.example.com or its URL`)
  }
  if (shape.kind === 'subdomain' && !host.endsWith(`.${shape.domain}`)) {
    throw new Error(
      `${named}: "${value}" gives ${host}, which isn't under ${shape.domain}; enter only your part of it`,
    )
  }
  return { host, kind: shape.kind }
}

export async function resolveHosts(hosts: string[], config: Record<string, unknown>) {
  const allowed: HostRule[] = []
  for (const [i, entry] of hosts.entries()) {
    const where = `hosts[${i}]`
    const shape = hostShape(entry)
    if ('error' in shape) throw new Error(`${where}: ${shape.error}`)
    const resolved = await resolveEntry(shape, config, where)
    if (resolved) allowed.push(resolved)
  }
  return allowed
}
