import type { SslMode } from './connection-string.ts'
import type { ConfigField } from './connector.ts'

export const TLS_SETTINGS = ['verified', 'unverified', 'off'] as const

export type TlsSetting = (typeof TLS_SETTINGS)[number]

export const TLS_KEY = 'tls'

export const CA_FILE_KEY = 'caFile'

export const DATABASE_HOST_KEY = 'host'

export const TLS_FIELDS: ConfigField[] = [
  {
    key: TLS_KEY,
    label: 'TLS',
    type: 'choice',
    choices: [
      {
        value: 'verified',
        label: 'Verified',
        description: "Encrypted, and the server's certificate is checked.",
      },
      {
        value: 'unverified',
        label: 'Encrypted, not verified',
        description:
          "Encrypted, but the certificate isn't checked: anyone in between could pose as the database.",
      },
      {
        value: 'off',
        label: 'Off',
        description:
          'Not encrypted. Only for a database on this computer, or behind an SSH tunnel, which encrypts only up to the bastion.',
        localOnly: { hostKey: DATABASE_HOST_KEY, defaultForLocalHost: true },
      },
    ],
  },
  {
    key: CA_FILE_KEY,
    label: 'CA file',
    type: 'path',
    shownFor: { key: TLS_KEY, value: 'verified' },
    description: 'Only for a server signed by a private authority. Empty for public ones, RDS and Supabase.',
  },
]

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/

export function isLocalHost(host: string) {
  const name = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
  return name === 'localhost' || name.endsWith('.localhost') || name === '::1' || LOOPBACK_V4.test(name)
}

const INSISTS_ON_TLS: ReadonlySet<SslMode> = new Set(['require', 'verify-ca', 'verify-full'])

export function tlsOfSslmode(sslmode: SslMode | 'unset', host: string): TlsSetting | 'unset' {
  if (sslmode === 'unset') return 'unset'
  if (INSISTS_ON_TLS.has(sslmode) || !isLocalHost(host)) return 'verified'
  return 'off'
}
