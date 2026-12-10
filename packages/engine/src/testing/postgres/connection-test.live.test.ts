import { afterEach, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import type { ConnectionTest } from '@etlo/connector-sdk'
import { cleanup, onceForAllTests, openTestEngine, owner, workspaceOf } from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS, TEST_AUTHORITY_CA_FILE, type ReaderSettings } from './server.ts'
import { confirmedAddress } from './sources.ts'

const LIVE_MS = 60_000

afterEach(cleanup)

type TestedSettings = Omit<ReaderSettings, 'tls' | 'caFile'> & {
  tls?: ReaderSettings['tls']
  caFile?: string
}

async function tested(settings: TestedSettings, tables: string[]) {
  const engine = await openTestEngine({ networkAccess: 'private' })
  return engine.testSource(owner, {
    connector: 'postgres',
    config: { ...settings, tables },
    confirmedHosts: [confirmedAddress(settings)],
  })
}

const stagesOf = (test: ConnectionTest) => test.passed.map(({ stage }) => stage)

const failedOf = (test: ConnectionTest) => (test.status === 'failed' ? test.failed : null)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'a connection that works passes every stage in order, and a role that only reads is warned of nothing',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe('create table works (id int primary key)')
      const passed = await tested(settings, ['works'])
      expect(passed.status).toBe('passed')
      expect(stagesOf(passed)).toEqual(['name', 'port', 'tls', 'sign-in', 'database', 'server', 'reads'])
      expect(passed.passed.find(({ stage }) => stage === 'tls')?.message).toBe(
        `Verified the certificate of localhost against the authority in ${TEST_AUTHORITY_CA_FILE}`,
      )
      expect(passed.passed.find(({ stage }) => stage === 'server')?.message).toStartWith(
        `Postgres ${version}`,
      )
      expect(passed.notes).toEqual([])
    },
    LIVE_MS,
  )

  test(
    'a wrong password fails the sign-in stage, saying to check it, without the password typed',
    async () => {
      const { settings } = await database()
      const failed = await tested({ ...settings, password: 'not-the-password-42' }, ['works'])
      expect(stagesOf(failed)).toEqual(['name', 'port', 'tls'])
      expect(failedOf(failed)).toEqual({
        stage: 'sign-in',
        message: `The server refused the password for user ${settings.user}: check the user and the password`,
      })
      expect(JSON.stringify(failed)).not.toContain('not-the-password-42')
    },
    LIVE_MS,
  )

  test(
    "a database that doesn't exist fails the database stage",
    async () => {
      const { settings } = await database()
      const failed = await tested({ ...settings, database: 'no_such_database' }, ['works'])
      expect(stagesOf(failed)).toEqual(['name', 'port', 'tls', 'sign-in'])
      expect(failedOf(failed)).toEqual({
        stage: 'database',
        message: 'There is no database no_such_database on this server: check the database name',
      })
    },
    LIVE_MS,
  )

  test(
    'a role with all its connections open fails the sign-in stage, saying to free one',
    async () => {
      const { settings } = await database()
      const held = [1, 2].map(
        () =>
          new SQL({
            hostname: settings.host,
            port: settings.port,
            username: settings.user,
            password: settings.password,
            database: settings.database,
            max: 1,
          }),
      )
      try {
        await Promise.all(held.map((sql) => sql`select 1`))
        const failed = await tested(settings, ['works'])
        expect(failedOf(failed)?.stage).toBe('sign-in')
        expect(failedOf(failed)?.message).toStartWith(
          `User ${settings.user} has as many connections open as its limit allows`,
        )
      } finally {
        await Promise.all(held.map((sql) => sql.close()))
      }
    },
    LIVE_MS,
  )

  test(
    'a role that can read none of the tables asked for fails the reads stage, naming them',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table hidden_one (id int);
        create table hidden_two (id int);
        revoke select on hidden_one, hidden_two from "${settings.user}";
      `)
      const failed = await tested(settings, ['hidden_one', 'hidden_two', 'not_there'])
      expect(stagesOf(failed)).toEqual(['name', 'port', 'tls', 'sign-in', 'database', 'server'])
      expect(failedOf(failed)).toEqual({
        stage: 'reads',
        message:
          `User ${settings.user} can read none of the tables asked for (public.hidden_one, public.hidden_two, ` +
          'public.not_there): grant it SELECT on them, or check their names in Tables',
      })
    },
    LIVE_MS,
  )

  test(
    'a table the role may not read, beside one it may, fails the reads stage naming it',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table open_one (id int);
        create table hidden_three (id int);
        revoke select on hidden_three from "${settings.user}";
      `)
      const failed = await tested(settings, ['open_one', 'hidden_three'])
      expect(failedOf(failed)).toEqual({
        stage: 'reads',
        message: `User ${settings.user} may not read public.hidden_three: grant it SELECT, or take it out of Tables`,
      })
    },
    LIVE_MS,
  )

  test(
    'with no tables asked for yet, the reads stage passes on what the role can read in the database',
    async () => {
      const { settings } = await database()
      const passed = await tested(settings, [])
      expect(passed.status).toBe('passed')
      expect(passed.passed.at(-1)).toMatchObject({ stage: 'reads' })
      expect(passed.passed.at(-1)?.message).toMatch(
        new RegExp(`^User ${settings.user} can read \\d+ tables? in`),
      )
    },
    LIVE_MS,
  )

  test(
    'a role that can write, or is a superuser, is warned with a script for a read-only role, and still passes',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table writable (id int);
        grant insert on writable to "${settings.user}";
      `)
      const writes = await tested(settings, ['writable'])
      expect(writes.status).toBe('passed')
      expect(writes.notes).toEqual([
        expect.objectContaining({
          kind: 'script',
          message: expect.stringContaining(`User ${settings.user} can change tables`),
          script: expect.stringContaining(`grant connect on database "${settings.database}" to etlo_reader;`),
        }),
      ])
      await superuser.unsafe(`revoke insert on writable from "${settings.user}"`)
      await superuser.unsafe(`alter role "${settings.user}" superuser`)
      try {
        const superuserTested = await tested(settings, ['writable'])
        expect(superuserTested.status).toBe('passed')
        expect(superuserTested.notes[0]?.message).toStartWith(`User ${settings.user} is a superuser`)
      } finally {
        await superuser.unsafe(`alter role "${settings.user}" nosuperuser`)
      }
    },
    LIVE_MS,
  )

  test(
    "a server's certificate from an authority this computer doesn't trust fails the TLS stage, naming the CA file",
    async () => {
      const { settings } = await database()
      const { caFile: _, ...trustingTheSystem } = settings
      const failed = await tested(trustingTheSystem, ['works'])
      expect(stagesOf(failed)).toEqual(['name', 'port'])
      expect(failedOf(failed)?.stage).toBe('tls')
      expect(failedOf(failed)?.message).toStartWith(
        "The certificate of localhost was issued by an authority this computer doesn't trust: if the server " +
          "uses a private authority, give the authority's certificate as the CA file",
      )
    },
    LIVE_MS,
  )

  test(
    'a certificate for another name fails the TLS stage, before the password is sent',
    async () => {
      const { settings } = await database()
      const failed = await tested({ ...settings, host: '127.0.0.1' }, ['works'])
      expect(stagesOf(failed)).toEqual(['name', 'port'])
      expect(failedOf(failed)).toEqual({
        stage: 'tls',
        message:
          "The certificate of 127.0.0.1 is for another name: connect by the host name the server's certificate is for",
      })
    },
    LIVE_MS,
  )

  test(
    'encrypted, not verified, connects to a certificate nothing vouches for, and says what it gave up',
    async () => {
      const { settings } = await database()
      const { caFile: _, ...trustingTheSystem } = settings
      const passed = await tested({ ...trustingTheSystem, host: '127.0.0.1', tls: 'unverified' }, [])
      expect(passed.status).toBe('passed')
      expect(passed.passed.find(({ stage }) => stage === 'tls')?.message).toBe(
        "Encrypted, but the certificate of 127.0.0.1 isn't checked: a server pretending to be it would get the password",
      )
    },
    LIVE_MS,
  )

  test(
    'a failed test saves nothing: adding the source fails with the same message',
    async () => {
      const { settings } = await database()
      const engine = await openTestEngine({ networkAccess: 'private' })
      const refused = await engine
        .createSource(owner, {
          name: 'Shop',
          connector: 'postgres',
          config: { ...settings, password: 'not-the-password-42', tables: ['works'] },
          confirmedHosts: [confirmedAddress(settings)],
        })
        .catch((error: Error) => error)
      expect((refused as Error).message).toBe(
        `The server refused the password for user ${settings.user}: check the user and the password`,
      )
      const sources = await workspaceOf(engine).sources()
      expect(sources.filter((source) => source.connector === 'postgres')).toEqual([])
    },
    LIVE_MS,
  )
})

test(
  "a host name that doesn't resolve, and a port nothing listens on, fail their own stages",
  async () => {
    const settings = { host: 'no-such-database.invalid', port: 5432, database: 'd', user: 'u', password: 'p' }
    const unnamed = await tested(settings, ['t'])
    expect(failedOf(unnamed)).toEqual({
      stage: 'name',
      message: "no-such-database.invalid didn't resolve to an address: check the host name",
    })
    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
    const port = closed.port
    closed.stop(true)
    const refused = await tested({ ...settings, host: '127.0.0.1', port }, ['t'])
    expect(stagesOf(refused)).toEqual(['name'])
    expect(failedOf(refused)?.stage).toBe('port')
  },
  LIVE_MS,
)

test(
  "a pooler's address is noted, whatever the test's outcome",
  async () => {
    const settings = { host: '127.0.0.1', port: 6432, database: 'd', user: 'u', password: 'p' }
    const failed = await tested(settings, ['t'])
    expect(failed.notes).toEqual([
      expect.objectContaining({ kind: 'note', message: expect.stringContaining('connection pooler') }),
    ])
  },
  LIVE_MS,
)
