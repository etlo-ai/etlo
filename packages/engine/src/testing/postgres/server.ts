import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SQL } from 'bun'
import type { ReplicationNames, TlsSetting } from '@etlo/connector-sdk'
import { onCleanup, until } from '../harness.ts'

const ALL_POSTGRES_VERSIONS = ['14', '19'] as const

type PostgresVersion = (typeof ALL_POSTGRES_VERSIONS)[number]

function isPostgresVersion(value: string): value is PostgresVersion {
  return (ALL_POSTGRES_VERSIONS as readonly string[]).includes(value)
}

function selectedPostgresVersions(raw = process.env.ETLO_POSTGRES_VERSIONS): readonly PostgresVersion[] {
  if (!raw?.trim()) return ALL_POSTGRES_VERSIONS
  const requested = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (requested.length === 0 || !requested.every(isPostgresVersion)) {
    throw new Error(
      `ETLO_POSTGRES_VERSIONS is "${raw}"; expected a comma-separated subset of ${ALL_POSTGRES_VERSIONS.join(',')}.`,
    )
  }
  return requested
}

export const POSTGRES_VERSIONS: readonly PostgresVersion[] = selectedPostgresVersions()

const SUPERUSER_PASSWORD = 'etlo-live-suite'

const READER_CONNECTION_LIMIT = 2

const STALE_DATABASE_MS = 2 * 60 * 60 * 1000

const READY_WITHIN_MS = 90_000

const SLOTS_RELEASED_WITHIN_MS = 10_000

const SLOTS_RELEASED_POLL_MS = 50

const DATABASE_NAME = /^etlo_([0-9a-z]+)_[0-9a-z]+$/

const TEST_AUTHORITY = join(import.meta.dir, '../../../../connectors/src/postgres/test-authority')

export const TEST_AUTHORITY_CA_FILE = join(TEST_AUTHORITY, 'ca.crt')

const CERTIFIED_NAME = 'localhost'

const SERVED_FILES = { 'server.key': '/etc/etlo/server.key', 'server.crt': '/etc/etlo/server.crt' }

const SERVES_WITHIN_MS = 15_000

const CERTIFICATE =
  'mkdir -p /etc/etlo && openssl req -new -x509 -days 3650 -nodes -subj /CN=localhost ' +
  '-keyout /etc/etlo/server.key -out /etc/etlo/server.crt 2>/dev/null && ' +
  'chown postgres /etc/etlo/server.key /etc/etlo/server.crt && chmod 600 /etc/etlo/server.key'

const SERVER_SETTINGS = [
  'wal_level=logical',
  'max_replication_slots=64',
  'max_wal_senders=64',
  'max_slot_wal_keep_size=1GB',
  'max_connections=400',
  'ssl=on',
  'ssl_cert_file=/etc/etlo/server.crt',
  'ssl_key_file=/etc/etlo/server.key',
  'fsync=off',
  'synchronous_commit=off',
  'full_page_writes=off',
]

export type ServerKind = 'shared' | 'uncapped' | 'one megabyte' | 'switching WAL files when idle'

interface Server {
  version: PostgresVersion
  kind: ServerKind
}

const SLOT_CAP = 'max_slot_wal_keep_size='

const ARCHIVE_TIMEOUT_S = 5

const imageOf = ({ version }: Server) => `postgres:${version}`

const CONTAINER_SUFFIX: Record<ServerKind, string> = {
  shared: '',
  uncapped: '-uncapped',
  'one megabyte': '-slot-cap-1mb',
  'switching WAL files when idle': '-archive-timeout',
}

const containerOf = ({ version, kind }: Server) => `etlo-live-postgres-${version}${CONTAINER_SUFFIX[kind]}`

const withoutSlotCap = SERVER_SETTINGS.filter((setting) => !setting.startsWith(SLOT_CAP))

const SETTINGS_OF: Record<ServerKind, string[]> = {
  shared: SERVER_SETTINGS,
  uncapped: withoutSlotCap,
  'one megabyte': [...withoutSlotCap, `${SLOT_CAP}1MB`],
  'switching WAL files when idle': [
    ...SERVER_SETTINGS,
    'archive_mode=on',
    'archive_command=/bin/true',
    `archive_timeout=${ARCHIVE_TIMEOUT_S}`,
  ],
}

const settingsOf = ({ kind }: Server) => SETTINGS_OF[kind]

const startCommand = (server: Server) =>
  `${CERTIFICATE} && exec docker-entrypoint.sh postgres ${settingsOf(server)
    .map((s) => `-c ${s}`)
    .join(' ')}`

const configLabel = (server: Server) =>
  new Bun.CryptoHasher('sha256')
    .update(`${imageOf(server)}\n${startCommand(server)}`)
    .digest('hex')
    .slice(0, 16)

interface Docker {
  ok: boolean
  out: string
}

async function docker(
  args: string[],
  env: Record<string, string | undefined> = process.env,
): Promise<Docker> {
  try {
    const run = Bun.spawn(['docker', ...args], { env, stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([run.stdout.text(), run.stderr.text(), run.exited])
    return { ok: code === 0, out: code === 0 ? out.trim() : err.trim() }
  } catch (error) {
    return { ok: false, out: String(error) }
  }
}

async function requireDocker(env: Record<string, string | undefined> = process.env) {
  const info = await docker(['info', '--format', '{{.ServerVersion}}'], env)
  if (!info.ok) {
    throw new Error(
      `The Postgres live suite runs against Postgres in Docker, and Docker isn't running (${info.out}). ` +
        'Please start Docker (OrbStack or Docker Desktop) and run it again.',
    )
  }
}

interface Address {
  host: string
  port: number
}

const started = new Map<string, Promise<Address>>()

function longLivedServer(server: Server) {
  const name = containerOf(server)
  let address = started.get(name)
  if (!address) {
    address = startedServer(server)
    started.set(name, address)
    address.catch(() => started.delete(name))
  }
  return address
}

const LOCK_POLL_MS = 100
const LOCK_STALE_MS = 180_000
const LOCK_WAIT_MS = READY_WITHIN_MS + 60_000

function ownerGone(lockDir: string): boolean {
  try {
    const pid = Number(readFileSync(join(lockDir, 'pid'), 'utf8').trim())
    if (!Number.isInteger(pid) || pid <= 0) return false
    process.kill(pid, 0)
    return false
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return true
    try {
      return Date.now() - statSync(lockDir).mtimeMs > LOCK_STALE_MS
    } catch {
      return false
    }
  }
}

function lockRoot(): string {
  return process.env.ETLO_TEST_RUN_FOLDER || tmpdir()
}

function tryAcquireLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir)
    writeFileSync(join(lockDir, 'pid'), `${process.pid}\n`)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    if (ownerGone(lockDir)) rmSync(lockDir, { recursive: true, force: true })
    return false
  }
}

async function withContainerLock<T>(name: string, work: () => Promise<T>): Promise<T> {
  const lockDir = join(lockRoot(), `etlo-live-lock-${name}`)
  const deadline = performance.now() + LOCK_WAIT_MS
  while (!tryAcquireLock(lockDir)) {
    if (performance.now() > deadline) {
      throw new Error(`Timed out waiting for container startup lock ${lockDir}.`)
    }
    await Bun.sleep(LOCK_POLL_MS)
  }
  try {
    return await work()
  } finally {
    rmSync(lockDir, { recursive: true, force: true })
  }
}

async function startedServer(server: Server): Promise<Address> {
  await requireDocker()
  const name = containerOf(server)
  return withContainerLock(name, () => ensureServerRunning(server, name))
}

async function ensureServerRunning(server: Server, name: string): Promise<Address> {
  const wanted = configLabel(server)
  const found = await docker([
    'inspect',
    '--format',
    '{{.State.Running}} {{index .Config.Labels "etlo.live.config"}}',
    name,
  ])
  const [running, label] = found.ok ? found.out.split(' ') : []
  if (found.ok && label !== wanted) await docker(['rm', '--force', name])
  if (!found.ok || label !== wanted) {
    const run = await docker([
      'run',
      '--detach',
      '--name',
      name,
      '--label',
      `etlo.live.config=${wanted}`,
      '--restart',
      'unless-stopped',
      '--shm-size',
      '256m',
      '--env',
      `POSTGRES_PASSWORD=${SUPERUSER_PASSWORD}`,
      '--publish',
      '127.0.0.1::5432',
      '--entrypoint',
      'sh',
      imageOf(server),
      '-c',
      startCommand(server),
    ])
    if (!run.ok && !run.out.includes('is already in use')) {
      throw new Error(`Couldn't start ${name}: ${run.out}`)
    }
  } else if (running !== 'true') {
    await docker(['start', name])
  }
  const published = await docker(['port', name, '5432/tcp'])
  const port = Number(published.out.split('\n')[0]?.split(':').at(-1))
  if (!published.ok || !Number.isInteger(port)) throw new Error(`${name} publishes no port: ${published.out}`)
  const address = { host: '127.0.0.1', port }
  await ready(address, name)
  await servingTheTestAuthority(name, address)
  return address
}

async function servingTheTestAuthority(name: string, address: Address) {
  const wanted = (await Bun.file(join(TEST_AUTHORITY, 'server.crt')).text()).trim()
  const served = await docker(['exec', name, 'cat', SERVED_FILES['server.crt']])
  if (served.ok && served.out === wanted) return
  for (const [file, target] of Object.entries(SERVED_FILES)) {
    const copy = `${target}.${crypto.randomUUID()}`
    const steps = [
      ['cp', join(TEST_AUTHORITY, file), `${name}:${copy}`],
      [
        'exec',
        '--user',
        'root',
        name,
        'sh',
        '-c',
        `chown postgres ${copy} && chmod 600 ${copy} && mv ${copy} ${target}`,
      ],
    ]
    for (const step of steps) {
      const done = await docker(step)
      if (!done.ok) throw new Error(`Couldn't give ${name} the test authority's certificate: ${done.out}`)
    }
  }
  const sql = superuser(address, 'postgres')
  try {
    await sql`select pg_reload_conf()`
  } finally {
    await sql.close()
  }
  await verifiedBy(name, address)
}

async function verifiedBy(name: string, { port }: Address) {
  const ca = await Bun.file(TEST_AUTHORITY_CA_FILE).text()
  const deadline = performance.now() + SERVES_WITHIN_MS
  for (;;) {
    const sql = new SQL({
      hostname: CERTIFIED_NAME,
      port,
      username: 'postgres',
      password: SUPERUSER_PASSWORD,
      database: 'postgres',
      max: 1,
      tls: { ca, servername: CERTIFIED_NAME, rejectUnauthorized: true },
    })
    try {
      await sql`select 1`
      return
    } catch (error) {
      if (performance.now() > deadline) {
        throw new Error(
          `${name} didn't serve the test authority's certificate within ${SERVES_WITHIN_MS} ms: ${error}`,
          {
            cause: error,
          },
        )
      }
      await Bun.sleep(250)
    } finally {
      await sql.close()
    }
  }
}

const superuser = ({ host, port }: Address, database: string) =>
  new SQL({ hostname: host, port, username: 'postgres', password: SUPERUSER_PASSWORD, database, max: 1 })

async function ready(address: Address, name: string) {
  const deadline = performance.now() + READY_WITHIN_MS
  for (;;) {
    const sql = superuser(address, 'postgres')
    try {
      await sql`select 1`
      return
    } catch (error) {
      if (performance.now() > deadline) {
        throw new Error(`${name} didn't answer within ${READY_WITHIN_MS} ms: ${error}`, { cause: error })
      }
      await Bun.sleep(250)
    } finally {
      await sql.close()
    }
  }
}

export interface ReaderSettings {
  host: string
  port: number
  database: string
  user: string
  password: string
  tls: TlsSetting
  caFile: string
}

export interface LiveDatabase {
  version: PostgresVersion
  kind: ServerKind
  settings: ReaderSettings
  superuser: SQL
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

export async function databaseOfItsOwn(
  version: PostgresVersion,
  kind: ServerKind = 'shared',
): Promise<LiveDatabase> {
  const address = await longLivedServer({ version, kind })
  const name = `etlo_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`
  const password = crypto.randomUUID().replaceAll('-', '')
  const cluster = superuser(address, 'postgres')
  try {
    await dropStale(cluster)
    await cluster.unsafe(
      `create role ${quoted(name)} login password '${password}' connection limit ${READER_CONNECTION_LIMIT}`,
    )
    await cluster.unsafe(`create database ${quoted(name)}`)
  } finally {
    await cluster.close()
  }
  const admin = superuser(address, name)
  onCleanup(() => dropped(address, name, admin))
  await admin.unsafe(`grant usage on schema public to ${quoted(name)}`)
  await admin.unsafe(`alter default privileges in schema public grant select on tables to ${quoted(name)}`)
  const settings: ReaderSettings = {
    host: CERTIFIED_NAME,
    port: address.port,
    database: name,
    user: name,
    password,
    tls: 'verified',
    caFile: TEST_AUTHORITY_CA_FILE,
  }
  return { version, kind, settings, superuser: admin }
}

const SLOT_HELD_WITHIN_MS = 10_000

export async function slotHeldElsewhere(
  { version, kind, settings, superuser }: LiveDatabase,
  names: ReplicationNames,
) {
  const holder = Bun.spawn(
    [
      'docker',
      'exec',
      containerOf({ version, kind }),
      'pg_recvlogical',
      '--username=postgres',
      `--dbname=${settings.database}`,
      `--slot=${names.slot}`,
      '--start',
      '--no-loop',
      '--option=proto_version=1',
      `--option=publication_names=${names.publication}`,
      '--file=/dev/null',
    ],
    { stdout: 'ignore', stderr: 'ignore' },
  )
  onCleanup(() => holder.kill())
  await until(
    () => superuser.unsafe(`select active from pg_replication_slots where slot_name = $1`, [names.slot]),
    (rows) => (rows as { active: boolean }[])[0]?.active === true,
    SLOT_HELD_WITHIN_MS,
  )
  return {
    async letGo() {
      await superuser.unsafe(
        `select pg_terminate_backend(active_pid) from pg_replication_slots where slot_name = $1`,
        [names.slot],
      )
    },
  }
}

async function dropped(address: Address, name: string, admin: SQL) {
  await admin.close()
  const cluster = superuser(address, 'postgres')
  try {
    await drop(cluster, name)
  } finally {
    await cluster.close()
  }
}

async function slotsReleased(cluster: SQL, name: string) {
  const deadline = performance.now() + SLOTS_RELEASED_WITHIN_MS
  for (;;) {
    const held: { pid: number }[] = await cluster.unsafe(
      `select active_pid as pid from pg_replication_slots where database = $1 and active_pid is not null`,
      [name],
    )
    if (held.length === 0) return
    if (performance.now() > deadline) {
      const pids = held.map(({ pid }) => pid).join(', ')
      throw new Error(
        `The replication slots of ${name} were still held by process ${pids} ${SLOTS_RELEASED_WITHIN_MS} ms after ` +
          'they were told to end. The live suite drops the database once it is two hours old, or drop it by hand ' +
          `(select pg_drop_replication_slot(slot_name) from pg_replication_slots where database = '${name}', then drop database)`,
      )
    }
    await cluster.unsafe(`select pg_terminate_backend(pid) from unnest($1::int[]) as pid`, [
      held.map(({ pid }) => pid),
    ])
    await Bun.sleep(SLOTS_RELEASED_POLL_MS)
  }
}

async function drop(cluster: SQL, name: string) {
  await slotsReleased(cluster, name)
  await cluster.unsafe(
    `select pg_drop_replication_slot(slot_name) from pg_replication_slots where database = $1`,
    [name],
  )
  await cluster.unsafe(`drop database if exists ${quoted(name)} with (force)`)
  await cluster.unsafe(`drop role if exists ${quoted(name)}`)
}

async function dropStale(cluster: SQL) {
  const rows: { datname: string }[] =
    await cluster`select datname from pg_database where datname like 'etlo\\_%'`
  for (const { datname } of rows) {
    const madeAt = DATABASE_NAME.exec(datname)?.[1]
    if (madeAt && Date.now() - parseInt(madeAt, 36) > STALE_DATABASE_MS) await drop(cluster, datname)
  }
}

const WAL_FILE_BYTES = 16n * 1024n * 1024n

const WAL_FILE_HEADER_BYTES = 40n

const RUNNING_TRANSACTIONS_LOGGED_EVERY_MS = 15_000

const IDLE_FOR_MS = RUNNING_TRANSACTIONS_LOGGED_EVERY_MS + 1_000

const IDLE_WITHIN_MS = 150_000

const IDLE_POLL_MS = 250

async function insertPositionOf(superuser: SQL) {
  const [row] = (await superuser.unsafe(`select pg_current_wal_insert_lsn()::text as position`)) as {
    position: string
  }[]
  const [high = '0', low = '0'] = row!.position.split('/')
  return (BigInt(`0x${high}`) << 32n) | BigInt(`0x${low}`)
}

export async function idleJustPastAWalSwitch(superuser: SQL) {
  const deadline = performance.now() + IDLE_WITHIN_MS
  let position = await insertPositionOf(superuser)
  let nudges = 0
  let since = performance.now()
  for (;;) {
    await Bun.sleep(IDLE_POLL_MS)
    const now = await insertPositionOf(superuser)
    if (now !== position) {
      position = now
      since = performance.now()
    } else if (performance.now() - since >= IDLE_FOR_MS) {
      if (position % WAL_FILE_BYTES === WAL_FILE_HEADER_BYTES) return
      nudges += 1
      await superuser.unsafe(`create table idle_nudge_${nudges} as select 1 as one`)
    }
    if (performance.now() > deadline) {
      throw new Error(
        `The server didn't fall idle just past a switch to a new WAL file within ${IDLE_WITHIN_MS} ms ` +
          `(archive_timeout ${ARCHIVE_TIMEOUT_S} s); last insert position ${position.toString(16)}`,
      )
    }
  }
}
