import { describe, expect, test } from 'bun:test'
import { driverTls, tlsFailureMessage, tlsFailureOf, tlsPassedMessage, type DriverTls } from './tls.ts'
import { RDS_AUTHORITIES, SUPABASE_AUTHORITIES } from './tls-authorities.ts'
import { isLocalHost, tlsOfSslmode } from './tls-settings.ts'

const PRIVATE_AUTHORITY = '-----BEGIN CERTIFICATE-----\nMIIBprivate\n-----END CERTIFICATE-----\n'

const files: Record<string, string> = { '/certs/ca.pem': PRIVATE_AUTHORITY, '/certs/notes.txt': 'hello' }

function read(path: string) {
  const text = files[path]
  if (text === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`)
  return text
}

const tlsFor = (config: Record<string, unknown>, host = 'db.example.com') => driverTls(config, host, read)

describe('the options a driver is handed', () => {
  test("verified is the default, checking the chain and the name against the system's authorities", () => {
    expect(tlsFor({})).toEqual({
      setting: 'verified',
      authority: { kind: 'system' },
      options: { rejectUnauthorized: true, servername: 'db.example.com', ca: undefined },
    })
  })

  test('on RDS and Supabase, verified checks against the bundled authorities the host name picks', () => {
    const rds = tlsFor({ tls: 'verified' }, 'shop.c9akciq32.eu-west-1.rds.amazonaws.com')
    expect(rds).toMatchObject({
      authority: { kind: 'bundled', provider: 'Amazon RDS' },
      options: { rejectUnauthorized: true, ca: RDS_AUTHORITIES },
    })
    const supabase = tlsFor({}, 'db.abcdefgh.supabase.co')
    expect(supabase).toMatchObject({
      authority: { kind: 'bundled', provider: 'Supabase' },
      options: { ca: SUPABASE_AUTHORITIES },
    })
  })

  test("an RDS Proxy, whose certificate is a public one, checks against the system's authorities", () => {
    const proxy = tlsFor({}, 'shop.proxy-c9akciq32.eu-west-1.rds.amazonaws.com')
    expect(proxy).toMatchObject({ authority: { kind: 'system' }, options: { ca: undefined } })
  })

  test('a CA file, read through the runtime, takes the place of every other authority', () => {
    const tls = tlsFor({ tls: 'verified', caFile: '/certs/ca.pem' }, 'db.abcdefgh.supabase.co')
    expect(tls).toEqual({
      setting: 'verified',
      authority: { kind: 'file', path: '/certs/ca.pem' },
      options: { rejectUnauthorized: true, servername: 'db.abcdefgh.supabase.co', ca: PRIVATE_AUTHORITY },
    })
  })

  test("a CA file that can't be read, or holds no certificate, says so", () => {
    expect(() => tlsFor({ caFile: '/certs/missing.pem' })).toThrow(
      "Couldn't read the CA file /certs/missing.pem: ENOENT: no such file or directory, open '/certs/missing.pem'",
    )
    expect(() => tlsFor({ caFile: '/certs/notes.txt' })).toThrow(
      '/certs/notes.txt holds no certificate: the CA file is the certificate of the authority, ' +
        'the text that starts -----BEGIN CERTIFICATE-----',
    )
  })

  test("encrypted, not verified, doesn't check the certificate", () => {
    expect(tlsFor({ tls: 'unverified' })).toEqual({
      setting: 'unverified',
      options: { rejectUnauthorized: false, servername: 'db.example.com', ca: undefined },
    })
  })

  test('off is for a database on this computer, and refused for any other', () => {
    expect(tlsFor({ tls: 'off' }, 'localhost')).toEqual({ setting: 'off' })
    expect(() => tlsFor({ tls: 'off' }, 'db.example.com')).toThrow(
      'TLS is off only for a database on this computer, and db.example.com is not: ' +
        'set TLS to Verified, or to Encrypted, not verified',
    )
  })

  test('off is for any database reached through an SSH tunnel, which encrypts the way to the bastion', () => {
    expect(tlsFor({ tls: 'off', connect: 'ssh-tunnel' }, 'db.internal')).toEqual({ setting: 'off' })
    expect(tlsPassedMessage({ setting: 'off' }, 'db.internal')).toBe(
      'Not encrypted from the bastion to db.internal: TLS is off, and the SSH tunnel encrypts only the way to the bastion',
    )
  })

  test('an address by number gets no server name, which TLS sends only for a name', () => {
    expect(tlsFor({}, '10.0.0.5')).toMatchObject({ options: { servername: undefined } })
  })

  test('a setting that is none of the three is refused', () => {
    expect(() => tlsFor({ tls: 'require' })).toThrow(
      'TLS has no setting "require": pick verified, unverified or off',
    )
  })
})

const tlsError = (code: string, message: string) => Object.assign(new Error(message), { code })

const VERIFIED: DriverTls = {
  setting: 'verified',
  authority: { kind: 'system' },
  options: { rejectUnauthorized: true, servername: 'db.example.com', ca: undefined },
}

const address = { host: 'db.example.com', port: 5432 }

describe('a failed TLS handshake', () => {
  test('is read from the codes the TLS layer gives', () => {
    expect(tlsFailureOf(tlsError('DEPTH_ZERO_SELF_SIGNED_CERT', 'self signed certificate'))).toEqual({
      kind: 'unknown-authority',
    })
    expect(tlsFailureOf(tlsError('SELF_SIGNED_CERT_IN_CHAIN', 'x'))).toEqual({ kind: 'unknown-authority' })
    expect(tlsFailureOf(tlsError('UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'x'))).toEqual({
      kind: 'unknown-authority',
    })
    expect(tlsFailureOf(tlsError('CERT_HAS_EXPIRED', 'certificate has expired'))).toEqual({ kind: 'expired' })
    expect(
      tlsFailureOf(
        tlsError(
          'ERR_TLS_CERT_ALTNAME_INVALID',
          "Hostname/IP does not match certificate's altnames: Host: db.example.com. is not in the cert's altnames: DNS:localhost",
        ),
      ),
    ).toEqual({ kind: 'wrong-name' })
    expect(tlsFailureOf(tlsError('ERR_SSL_WRONG_VERSION_NUMBER', 'wrong version number'))).toEqual({
      kind: 'handshake',
      detail: 'wrong version number',
    })
  })

  test("is not a TLS failure when the error isn't one", () => {
    expect(tlsFailureOf(tlsError('28P01', 'password authentication failed'))).toBeNull()
    expect(tlsFailureOf(new Error('Connection terminated unexpectedly'))).toBeNull()
  })

  test('an unknown authority names the file or bundle that would fix it', () => {
    expect(tlsFailureMessage({ kind: 'unknown-authority' }, VERIFIED, address)).toBe(
      "The certificate of db.example.com was issued by an authority this computer doesn't trust: if the server " +
        "uses a private authority, give the authority's certificate as the CA file (on Amazon RDS reached by " +
        "a name of your own, AWS's global-bundle.pem; on Supabase, the certificate in the project's database " +
        'settings)',
    )
    const rds: DriverTls = { ...VERIFIED, authority: { kind: 'bundled', provider: 'Amazon RDS' } }
    expect(tlsFailureMessage({ kind: 'unknown-authority' }, rds, address)).toBe(
      "The certificate of db.example.com wasn't issued by an authority of Amazon RDS, which Etlo bundles: " +
        "download Amazon RDS's current bundle (global-bundle.pem) and give it as the CA file",
    )
    const file: DriverTls = { ...VERIFIED, authority: { kind: 'file', path: '/certs/ca.pem' } }
    expect(tlsFailureMessage({ kind: 'unknown-authority' }, file, address)).toBe(
      "The certificate of db.example.com wasn't issued by the authority in /certs/ca.pem: " +
        "give the certificate of the authority that issued the server's as the CA file",
    )
  })

  test('a name that does not match, an expired certificate and a server without TLS each say what to do', () => {
    expect(tlsFailureMessage({ kind: 'wrong-name' }, VERIFIED, address)).toBe(
      "The certificate of db.example.com is for another name: connect by the host name the server's " +
        'certificate is for',
    )
    expect(tlsFailureMessage({ kind: 'expired' }, VERIFIED, address)).toBe(
      'The certificate of db.example.com has expired: whoever runs the server needs to renew it',
    )
    expect(tlsFailureMessage({ kind: 'no-tls' }, VERIFIED, address)).toBe(
      "db.example.com:5432 doesn't offer TLS, so the connection can't be encrypted: turn on TLS on the server",
    )
    expect(tlsFailureMessage({ kind: 'no-tls' }, VERIFIED, { host: 'localhost', port: 5432 })).toBe(
      "localhost:5432 doesn't offer TLS, so the connection can't be encrypted: turn on TLS on the server, " +
        'or set TLS to Off for a database on this computer',
    )
  })
})

describe('a TLS stage that passed', () => {
  test('says what the certificate was checked against, or what was given up', () => {
    expect(tlsPassedMessage(VERIFIED, 'db.example.com')).toBe(
      "Verified the certificate of db.example.com against this computer's authorities",
    )
    expect(
      tlsPassedMessage(
        { ...VERIFIED, authority: { kind: 'bundled', provider: 'Supabase' } },
        'db.abc.supabase.co',
      ),
    ).toBe(
      'Verified the certificate of db.abc.supabase.co against the authority of Supabase, which Etlo bundles',
    )
    expect(
      tlsPassedMessage({ ...VERIFIED, authority: { kind: 'file', path: '/certs/ca.pem' } }, 'db.example.com'),
    ).toBe('Verified the certificate of db.example.com against the authority in /certs/ca.pem')
    expect(
      tlsPassedMessage(
        {
          setting: 'unverified',
          options: { rejectUnauthorized: false, servername: undefined, ca: undefined },
        },
        'db.example.com',
      ),
    ).toBe(
      "Encrypted, but the certificate of db.example.com isn't checked: a server pretending to be it would get " +
        'the password',
    )
    expect(tlsPassedMessage({ setting: 'off' }, 'localhost')).toBe(
      'Not encrypted: TLS is off, for a database on this computer',
    )
  })
})

describe('a local address', () => {
  test.each(['localhost', 'LOCALHOST', 'db.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]'])(
    '%s is on this computer',
    (host) => {
      expect(isLocalHost(host)).toBe(true)
    },
  )

  test.each(['db.example.com', '10.0.0.5', '192.168.1.2', 'localhost.example.com', '128.0.0.1', '', '::2'])(
    '%s is not',
    (host) => {
      expect(isLocalHost(host)).toBe(false)
    },
  )
})

describe("a pasted connection string's sslmode", () => {
  test('that verifies, or requires TLS, is Verified on any host', () => {
    for (const mode of ['verify-full', 'verify-ca', 'require'] as const) {
      expect(tlsOfSslmode(mode, 'db.example.com')).toBe('verified')
      expect(tlsOfSslmode(mode, 'localhost')).toBe('verified')
    }
  })

  test("that doesn't insist on TLS is Off on this computer and Verified anywhere else", () => {
    for (const mode of ['disable', 'allow', 'prefer'] as const) {
      expect(tlsOfSslmode(mode, 'localhost')).toBe('off')
      expect(tlsOfSslmode(mode, 'db.example.com')).toBe('verified')
    }
  })

  test('left out leaves the setting as it is', () => {
    expect(tlsOfSslmode('unset', 'localhost')).toBe('unset')
  })
})
