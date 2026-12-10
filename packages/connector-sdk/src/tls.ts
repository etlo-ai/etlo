import { isLocalHost, TLS_SETTINGS, type TlsSetting } from './tls-settings.ts'
import { throughATunnel } from './tunnel-settings.ts'
import { RDS_AUTHORITIES, SUPABASE_AUTHORITIES } from './tls-authorities.ts'

export type BundledProvider = 'Amazon RDS' | 'Supabase'

export type Authority =
  | { kind: 'system' }
  | { kind: 'bundled'; provider: BundledProvider }
  | { kind: 'file'; path: string }

export interface DriverTlsOptions {
  rejectUnauthorized: boolean
  servername: string | undefined
  ca: string | undefined
}

export type DriverTls =
  | { setting: 'off' }
  | { setting: 'unverified'; options: DriverTlsOptions }
  | { setting: 'verified'; authority: Authority; options: DriverTlsOptions }

export type TlsFailure =
  | { kind: 'no-tls' }
  | { kind: 'unknown-authority' }
  | { kind: 'wrong-name' }
  | { kind: 'expired' }
  | { kind: 'handshake'; detail: string }

export interface TlsAddress {
  host: string
  port: number
}

const BUNDLES: Record<BundledProvider, string> = {
  'Amazon RDS': RDS_AUTHORITIES,
  Supabase: SUPABASE_AUTHORITIES,
}

const FIX_OF_BUNDLE: Record<BundledProvider, string> = {
  'Amazon RDS': "download Amazon RDS's current bundle (global-bundle.pem) and give it as the CA file",
  Supabase: "give the certificate in the Supabase project's database settings as the CA file",
}

const PEM_CERTIFICATE = '-----BEGIN CERTIFICATE-----'

const IP_ADDRESS = /^[\d.]+$|:/

const UNKNOWN_AUTHORITY = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_UNTRUSTED',
  'CERT_SIGNATURE_FAILURE',
])

const TLS_CODE = /CERT|SSL|TLS/

function settingOf(config: Record<string, unknown>): TlsSetting {
  const value = config.tls ?? 'verified'
  const setting = TLS_SETTINGS.find((known) => known === value)
  if (!setting) throw new Error(`TLS has no setting "${String(value)}": pick ${listed(TLS_SETTINGS)}`)
  return setting
}

const listed = (names: readonly string[]) => `${names.slice(0, -1).join(', ')} or ${names.at(-1)}`

function bundledFor(host: string): BundledProvider | null {
  const name = host.toLowerCase()
  const labels = name.split('.')
  const onRds = name.endsWith('.rds.amazonaws.com') || name.endsWith('.rds.amazonaws.com.cn')
  if (onRds && !labels.some((label) => label.startsWith('proxy-'))) return 'Amazon RDS'
  if (name.endsWith('.supabase.co') || name.endsWith('.supabase.com')) return 'Supabase'
  return null
}

function caFileText(path: string, read: (path: string) => string) {
  let text: string
  try {
    text = read(path)
  } catch (error) {
    throw new Error(`Couldn't read the CA file ${path}: ${error instanceof Error ? error.message : error}`, {
      cause: error,
    })
  }
  if (!text.includes(PEM_CERTIFICATE)) {
    throw new Error(
      `${path} holds no certificate: the CA file is the certificate of the authority, the text that starts ${PEM_CERTIFICATE}`,
    )
  }
  return text
}

function verified(config: Record<string, unknown>, host: string, read: (path: string) => string) {
  const servername = IP_ADDRESS.test(host) ? undefined : host
  const path = typeof config.caFile === 'string' ? config.caFile.trim() : ''
  if (path) {
    const authority: Authority = { kind: 'file', path }
    return { authority, options: { rejectUnauthorized: true, servername, ca: caFileText(path, read) } }
  }
  const provider = bundledFor(host)
  const authority: Authority = provider ? { kind: 'bundled', provider } : { kind: 'system' }
  const ca = provider ? BUNDLES[provider] : undefined
  return { authority, options: { rejectUnauthorized: true, servername, ca } }
}

export function driverTls(
  config: Record<string, unknown>,
  host: string,
  read: (path: string) => string,
): DriverTls {
  const setting = settingOf(config)
  if (setting === 'off') {
    if (isLocalHost(host) || throughATunnel(config)) return { setting }
    throw new Error(
      `TLS is off only for a database on this computer, and ${host} is not: ` +
        'set TLS to Verified, or to Encrypted, not verified',
    )
  }
  if (setting === 'unverified') {
    const servername = IP_ADDRESS.test(host) ? undefined : host
    return { setting, options: { rejectUnauthorized: false, servername, ca: undefined } }
  }
  return { setting, ...verified(config, host, read) }
}

export function tlsFailureOf(error: unknown): TlsFailure | null {
  if (!(error instanceof Error)) return null
  const code = String((error as { code?: unknown }).code ?? '')
  if (UNKNOWN_AUTHORITY.has(code)) return { kind: 'unknown-authority' }
  if (code === 'CERT_HAS_EXPIRED') return { kind: 'expired' }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return { kind: 'wrong-name' }
  if (TLS_CODE.test(code)) return { kind: 'handshake', detail: error.message }
  return null
}

function unknownAuthority(authority: Authority, host: string) {
  if (authority.kind === 'file') {
    return (
      `The certificate of ${host} wasn't issued by the authority in ${authority.path}: ` +
      "give the certificate of the authority that issued the server's as the CA file"
    )
  }
  if (authority.kind === 'bundled') {
    return (
      `The certificate of ${host} wasn't issued by an authority of ${authority.provider}, which Etlo bundles: ` +
      FIX_OF_BUNDLE[authority.provider]
    )
  }
  return (
    `The certificate of ${host} was issued by an authority this computer doesn't trust: if the server uses a ` +
    "private authority, give the authority's certificate as the CA file (on Amazon RDS reached by a name of " +
    "your own, AWS's global-bundle.pem; on Supabase, the certificate in the project's database settings)"
  )
}

export function tlsFailureMessage(failure: TlsFailure, tls: DriverTls, { host, port }: TlsAddress) {
  switch (failure.kind) {
    case 'no-tls': {
      const local = isLocalHost(host) ? ', or set TLS to Off for a database on this computer' : ''
      return `${host}:${port} doesn't offer TLS, so the connection can't be encrypted: turn on TLS on the server${local}`
    }
    case 'unknown-authority':
      return unknownAuthority(tls.setting === 'verified' ? tls.authority : { kind: 'system' }, host)
    case 'wrong-name':
      return `The certificate of ${host} is for another name: connect by the host name the server's certificate is for`
    case 'expired':
      return `The certificate of ${host} has expired: whoever runs the server needs to renew it`
    case 'handshake':
      return (
        `TLS with ${host} failed (${failure.detail}): check that the port is the server's own, not another ` +
        "service's, and that the server offers TLS 1.2 or later"
      )
  }
}

function checkedAgainst(authority: Authority) {
  if (authority.kind === 'file') return `the authority in ${authority.path}`
  if (authority.kind === 'bundled') return `the authority of ${authority.provider}, which Etlo bundles`
  return "this computer's authorities"
}

export function tlsPassedMessage(tls: DriverTls, host: string) {
  if (tls.setting === 'off' && isLocalHost(host)) {
    return 'Not encrypted: TLS is off, for a database on this computer'
  }
  if (tls.setting === 'off') {
    return `Not encrypted from the bastion to ${host}: TLS is off, and the SSH tunnel encrypts only the way to the bastion`
  }
  if (tls.setting === 'unverified') {
    return `Encrypted, but the certificate of ${host} isn't checked: a server pretending to be it would get the password`
  }
  return `Verified the certificate of ${host} against ${checkedAgainst(tls.authority)}`
}
