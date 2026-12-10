import { afterEach, describe, expect, test } from 'bun:test'
import {
  cleanup,
  duckdbOf,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  recordingLogger,
  syncToEnd,
  until,
  workspaceOf,
} from '../harness.ts'
import { databaseOfItsOwn, POSTGRES_VERSIONS } from './server.ts'
import { addedPostgres, confirmedAddress } from './sources.ts'

const LIVE_MS = 60_000

const CANCELLED_WITHIN_MS = 3_000

afterEach(cleanup)

describe.each(POSTGRES_VERSIONS)('Postgres %s', (version) => {
  const database = onceForAllTests(() => databaseOfItsOwn(version))

  test(
    'a sync reads over TLS by default, and over a plain connection only when TLS is off for this computer',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create view tls_seen as
          select ssl from pg_stat_ssl where pid = pg_backend_pid();
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const verified = await addedPostgres(engine, settings, ['tls_seen'])
      expect(verified.first).toMatchObject({ status: 'succeeded' })
      const plain = await addedPostgres(engine, { ...settings, tls: 'off' }, ['tls_seen'])
      expect(plain.first).toMatchObject({ status: 'succeeded' })
      const seen = async (id: string) =>
        duckdbOf(engine).rows<{ ssl: boolean }>(`select ssl from "${id}".tls_seen`)
      expect(await seen(verified.id)).toEqual([{ ssl: true }])
      expect(await seen(plain.id)).toEqual([{ ssl: false }])
    },
    LIVE_MS,
  )

  test(
    'every session is read-only, named Etlo, with timeouts of its own, row security off, UTC and ISO dates, and a sync reads on one connection',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table plain (id int primary key);
        insert into plain values (1);
        create view session_seen as select
          current_setting('transaction_read_only') as read_only,
          current_setting('application_name') as application_name,
          current_setting('statement_timeout') as statement_timeout,
          current_setting('lock_timeout') as lock_timeout,
          current_setting('idle_in_transaction_session_timeout') as idle_in_transaction_timeout,
          current_setting('row_security') as row_security,
          current_setting('TimeZone') as time_zone,
          current_setting('DateStyle') as date_style,
          (select count(*) from pg_stat_activity where usename = current_user) as connections;
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['plain', 'session_seen'])
      expect(first).toMatchObject({ status: 'succeeded' })
      const [seen] = await duckdbOf(engine).rows<Record<string, string | number>>(
        `select * exclude (_deleted, _synced_at, _sync_errors) from "${id}".session_seen`,
      )
      expect(seen).toEqual({
        read_only: 'on',
        application_name: 'Etlo',
        statement_timeout: '1h',
        lock_timeout: '10s',
        idle_in_transaction_timeout: '1min',
        row_security: 'off',
        time_zone: 'UTC',
        date_style: 'ISO, MDY',
        connections: 1,
      })
    },
    LIVE_MS,
  )
  test(
    'a read row-level security would cut short fails its stream and lands nothing of the table',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table notes (id int primary key, owner text);
        insert into notes values (1, 'someone else'), (2, '${settings.user}');
        alter table notes enable row level security;
        create policy own_notes on notes for select using (owner = current_user);
        create table tags (id int primary key);
        insert into tags values (1);
      `)
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { id, first } = await addedPostgres(engine, settings, ['notes', 'tags'])
      expect(first.status).toBe('partial')
      const [run] = await engine.syncHistory(owner, id, 1)
      const notes = run?.streams?.find(({ stream }) => stream === 'notes')
      expect(notes).toMatchObject({ status: 'failed' })
      expect(notes?.error).toContain('row-level security')
      const count = async (table: string) =>
        (await duckdbOf(engine).rows<{ n: number }>(`select count(*)::int as n from "${id}".${table}`))[0]?.n
      expect({ notes: await count('notes'), tags: await count('tags') }).toEqual({ notes: 0, tags: 1 })
    },
    LIVE_MS,
  )

  test(
    'no error, log line or run record holds the password',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`create table items (id int primary key); insert into items values (1);`)
      const { log, lines } = recordingLogger()
      const engine = await openTestEngine({ networkAccess: 'private', log })
      const { id } = await addedPostgres(engine, settings, ['items'])
      const source = await workspaceOf(engine).source(id)
      await workspaceOf(engine).saveSource({
        ...source!,
        config: { ...source!.config, tables: ['items', settings.password] },
      })
      const failed = await syncToEnd(engine, id)
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain('***')
      await superuser.unsafe(`alter role "${settings.user}" password 'changed-elsewhere'`)
      onCleanup(() => superuser.unsafe(`alter role "${settings.user}" password '${settings.password}'`))
      expect((await syncToEnd(engine, id)).error).toContain('password authentication failed')

      const runs = await engine.syncHistory(owner, id, 10)
      const report = await engine.syncReport(owner, id, { appVersion: 'test' })
      const trace = await engine.syncTrace(owner, id)
      const seen = JSON.stringify({ failed, runs, report, trace, lines })
      expect(runs).toHaveLength(3)
      expect(seen).not.toContain(settings.password)
    },
    LIVE_MS,
  )

  test(
    'stopping a sync cancels its statement on the server, and the next sync works',
    async () => {
      const { superuser, settings } = await database()
      await superuser.unsafe(`
        create table pace (slow boolean);
        insert into pace values (true);
        create view slow_read as select pg_sleep(case when slow then 60 else 0 end)::text as slept from pace;
      `)
      const reading = () =>
        superuser<{ n: number }[]>`
          select count(*)::int as n from pg_stat_activity
          where usename = ${settings.user} and state = 'active' and query like 'copy%'`.then(
          ([row]) => row?.n,
        )
      const engine = await openTestEngine({ networkAccess: 'private' })
      const { result: source } = await engine.createSource(owner, {
        name: 'Slow',
        connector: 'postgres',
        config: { ...settings, tables: ['slow_read'] },
        confirmedHosts: [confirmedAddress(settings)],
      })
      await until(reading, (n) => n === 1, 10_000)
      const stopped = performance.now()
      await engine.stopSync(owner, source.id)
      await until(reading, (n) => n === 0, CANCELLED_WITHIN_MS)
      expect(performance.now() - stopped).toBeLessThan(CANCELLED_WITHIN_MS)

      await superuser.unsafe(`update pace set slow = false`)
      expect(await syncToEnd(engine, source.id)).toMatchObject({ status: 'succeeded', records: 1 })
    },
    LIVE_MS,
  )
})
