import { describe, expect, test } from 'bun:test'
import { poolerOf, readOnlyRoleScript, serverVerdict, signInFailure } from './connection-rules.ts'

describe('the server stage', () => {
  test.each([
    ['CockroachDB', 'CockroachDB CCL v24.1.0 (x86_64-pc-linux-gnu, built 2024/05/15 21:28:29, go1.22.2)'],
    [
      'Redshift',
      'PostgreSQL 8.0.2 on i686-pc-linux-gnu, compiled by GCC gcc (GCC) 3.4.2 20041017 (Red Hat 3.4.2-6.fc3), Redshift 1.0.77467',
    ],
    ['YugabyteDB', 'PostgreSQL 11.2-YB-2.18.0.0-b0 on x86_64-pc-linux-gnu, compiled by clang version 15.0.3'],
    ['YugabyteDB', 'PostgreSQL 15.2-YB-2.25.0.0-b0 on x86_64-pc-linux-gnu, compiled by clang version 17.0.6'],
  ])('refuses %s by name, whatever version it reports', (name, version) => {
    const verdict = serverVerdict(version)
    expect(verdict.status).toBe('refused')
    expect(verdict.message).toContain(name)
    expect(verdict.message).toContain("isn't Postgres")
  })

  test('refuses Postgres older than 14, saying which version it is', () => {
    expect(serverVerdict('PostgreSQL 13.16 (Debian 13.16-1.pgdg120+1) on aarch64-unknown-linux-gnu')).toEqual(
      {
        status: 'refused',
        message:
          'This server runs Postgres 13.16, older than 14, the oldest Etlo reads: upgrade it to read it here',
      },
    )
    expect(serverVerdict('PostgreSQL 9.6.24 on x86_64-pc-linux-gnu').message).toContain('9.6.24')
  })

  test('takes Postgres 14 and later', () => {
    expect(serverVerdict('PostgreSQL 14.13 (Debian 14.13-1.pgdg120+1) on x86_64-pc-linux-gnu')).toEqual({
      status: 'accepted',
      message: 'Postgres 14.13',
    })
    expect(serverVerdict('PostgreSQL 19devel on aarch64-apple-darwin').message).toBe('Postgres 19devel')
  })

  test("refuses a server whose version it can't read", () => {
    expect(serverVerdict('MySQL 8.0.36')).toMatchObject({ status: 'refused' })
  })
})

describe('a pooler', () => {
  test.each([
    ['aws-0-eu-central-1.pooler.supabase.com', 6543, "Supabase's pooler"],
    ['aws-0-eu-central-1.pooler.supabase.com', 5432, "Supabase's pooler"],
    ['ep-cool-darkness-123456-pooler.eu-central-1.aws.neon.tech', 5432, "Neon's pooler"],
    ['db.internal', 6432, "PgBouncer's port"],
  ])('is recognised by its address, %s:%d', (host, port, which) => {
    expect(poolerOf(host, port)).toContain(which)
  })

  test("isn't seen in a database's own address", () => {
    expect(poolerOf('db.abcdefgh.supabase.co', 5432)).toBeNull()
    expect(poolerOf('ep-cool-darkness-123456.eu-central-1.aws.neon.tech', 5432)).toBeNull()
  })
})

describe('the sign-in stage', () => {
  const at = { user: 'etlo', database: 'shop', host: 'db.example.com', port: 5432 }
  const serverError = (code: string, message: string) => Object.assign(new Error(message), { code })

  test('a wrong password says to check the user and the password', () => {
    expect(signInFailure(serverError('28P01', 'password authentication failed for user "etlo"'), at)).toEqual(
      {
        stage: 'sign-in',
        message: 'The server refused the password for user etlo: check the user and the password',
      },
    )
  })

  test('no entry for this address names the address the server saw', () => {
    const message = 'no pg_hba.conf entry for host "203.0.113.7", user "etlo", database "shop", no encryption'
    const failure = signInFailure(serverError('28000', message), at)
    expect(failure.stage).toBe('sign-in')
    expect(failure.message).toStartWith(
      'The server has no entry for this machine, which it saw at 203.0.113.7: add that address',
    )
  })

  test('a database that does not exist is the database stage', () => {
    expect(signInFailure(serverError('3D000', 'database "shop" does not exist'), at)).toEqual({
      stage: 'database',
      message: 'There is no database shop on this server: check the database name',
    })
  })

  test('too many connections, for the role or the server, says what to free', () => {
    const forRole = signInFailure(serverError('53300', 'too many connections for role "etlo"'), at)
    expect(forRole.message).toStartWith('User etlo has as many connections open as its limit allows')
    const forServer = signInFailure(serverError('53300', 'sorry, too many clients already'), at)
    expect(forServer.message).toStartWith('The server has no connection free')
  })

  test("a pooler that refuses Etlo's session settings says to use the direct address", () => {
    const pooler = serverError('08P01', 'unsupported startup parameter: options')
    expect(signInFailure(pooler, at).message).toContain("database's direct address")
  })
})

test('the read-only role script grants reading the schemas asked for, in the database asked for', () => {
  expect(readOnlyRoleScript('my "shop"', ['public', 'Sales'])).toBe(
    [
      "create role etlo_reader login password 'choose a password';",
      'grant connect on database "my ""shop""" to etlo_reader;',
      'grant usage on schema "public" to etlo_reader;',
      'grant select on all tables in schema "public" to etlo_reader;',
      'alter default privileges in schema "public" grant select on tables to etlo_reader;',
      'grant usage on schema "Sales" to etlo_reader;',
      'grant select on all tables in schema "Sales" to etlo_reader;',
      'alter default privileges in schema "Sales" grant select on tables to etlo_reader;',
    ].join('\n'),
  )
})
