import { errorMessage, type ConnectionStage } from '@etlo/connector-sdk'

const OLDEST_MAJOR = 14

export type ServerVerdict = { status: 'accepted' | 'refused'; message: string }

const LOOKALIKES: { name: string; test: RegExp }[] = [
  { name: 'CockroachDB', test: /CockroachDB/i },
  { name: 'Redshift', test: /Redshift/i },
  { name: 'YugabyteDB', test: /-YB-|YugabyteDB/i },
]

const POSTGRES_VERSION = /^PostgreSQL ((\d+)\S*)/

export function serverVerdict(version: string): ServerVerdict {
  const lookalike = LOOKALIKES.find(({ test }) => test.test(version))
  if (lookalike) {
    return {
      status: 'refused',
      message: `This server is ${lookalike.name}, which speaks Postgres' protocol but isn't Postgres: Etlo reads Postgres ${OLDEST_MAJOR} and later only`,
    }
  }
  const [, shown, major] = POSTGRES_VERSION.exec(version) ?? []
  if (!shown || !major) {
    return {
      status: 'refused',
      message: `This server calls itself "${version.slice(0, 80)}", which isn't a Postgres Etlo knows: it reads Postgres ${OLDEST_MAJOR} and later only`,
    }
  }
  if (Number(major) < OLDEST_MAJOR) {
    return {
      status: 'refused',
      message: `This server runs Postgres ${shown}, older than ${OLDEST_MAJOR}, the oldest Etlo reads: upgrade it to read it here`,
    }
  }
  return { status: 'accepted', message: `Postgres ${shown}` }
}

const POOLERS: { which: string; matches: (host: string, port: number) => boolean }[] = [
  { which: "Supabase's pooler", matches: (host) => host.endsWith('.pooler.supabase.com') },
  { which: "Neon's pooler", matches: (host) => /-pooler\.[^.]+(\.[^.]+)*\.neon\.tech$/.test(host) },
  { which: "PgBouncer's port", matches: (_host, port) => port === 6432 },
]

export function poolerOf(host: string, port: number): string | null {
  const pooler = POOLERS.find(({ matches }) => matches(host.toLowerCase(), port))
  if (!pooler) return null
  return (
    `${host}:${port} looks like a connection pooler (${pooler.which}). Reading tables works through it; ` +
    "following changes by logical replication will need the database's direct address."
  )
}

export interface SignInAt {
  user: string
  database: string
  host: string
  port: number
}

export interface SignInFailure {
  stage: Extract<ConnectionStage, 'sign-in' | 'database'>
  message: string
}

const SERVER_SAW = /pg_hba\.conf (?:rejects connection|entry) for host "([^"]+)"/

const codeOf = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? '')

export function signInFailure(error: unknown, { user, database, host, port }: SignInAt): SignInFailure {
  const said = errorMessage(error)
  const signIn = (message: string): SignInFailure => ({ stage: 'sign-in', message })
  switch (codeOf(error)) {
    case '28P01':
      return signIn(`The server refused the password for user ${user}: check the user and the password`)
    case '28000': {
      const saw = SERVER_SAW.exec(said)?.[1]
      if (!saw) return signIn(`The server refused user ${user}: ${said}`)
      return signIn(
        `The server has no entry for this machine, which it saw at ${saw}: add that address to the addresses ` +
          "it lets in (pg_hba.conf, or your provider's network settings), then test again",
      )
    }
    case '3D000':
      return {
        stage: 'database',
        message: `There is no database ${database} on this server: check the database name`,
      }
    case '53300':
      if (said.includes('for role')) {
        return signIn(
          `User ${user} has as many connections open as its limit allows: close some, or raise its limit ` +
            '(alter role … connection limit), then test again',
        )
      }
      return signIn(
        'The server has no connection free (too many clients): close some, or raise max_connections, then test again',
      )
    case '57P03':
      return signIn('The server is starting up or shutting down: test again in a moment')
    case '08P01':
      if (said.includes('startup parameter')) {
        return signIn(
          `${host}:${port} is a connection pooler that refuses the session settings Etlo sends (${said}): ` +
            "use the database's direct address instead",
        )
      }
      return signIn(`The server broke off the sign-in: ${said}`)
    default:
      if (said.includes('Connection terminated')) {
        return signIn(
          `${host}:${port} closed the connection before Etlo could sign in: check that it is a Postgres server`,
        )
      }
      return signIn(`Signing in as ${user} failed: ${said}`)
  }
}

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`

const READ_ONLY_ROLE = 'etlo_reader'

export function readOnlyRoleScript(database: string, schemas: string[]) {
  return [
    `create role ${READ_ONLY_ROLE} login password 'choose a password';`,
    `grant connect on database ${identifier(database)} to ${READ_ONLY_ROLE};`,
    ...schemas.flatMap((schema) => [
      `grant usage on schema ${identifier(schema)} to ${READ_ONLY_ROLE};`,
      `grant select on all tables in schema ${identifier(schema)} to ${READ_ONLY_ROLE};`,
      `alter default privileges in schema ${identifier(schema)} grant select on tables to ${READ_ONLY_ROLE};`,
    ]),
  ].join('\n')
}
