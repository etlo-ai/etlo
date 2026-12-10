import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { join } from 'node:path'
import type { StreamOutcome, StreamStats } from '../../shared/types.ts'
import { cleanup, onCleanup, temporaryFolder } from '../../testing/harness.ts'
import {
  MetaDatabase,
  SCHEDULER,
  afterOutcome,
  leftOutStreams,
  newStreamRecord,
  type FinishedRunFields,
  type StreamRecord,
} from './index.ts'
import {
  applyStreamOutcomes,
  backfillSyncedRecords,
  clearSyncedRecords,
  forgetSourceStreams,
} from './stream-records.ts'

afterEach(cleanup)
afterEach(() => setSystemTime())

const succeeded = (records: number): FinishedRunFields => ({
  status: 'succeeded',
  error: null,
  failure: null,
  records,
  changedTables: [],
  warnings: null,
  notes: null,
  streams: null,
  changeNotes: null,
  syncedWith: null,
  peakMemoryBytes: null,
})

async function openMeta() {
  const dir = await temporaryFolder('etlo-meta-stream-records-')
  const path = join(dir, 'meta.sqlite')
  const meta = MetaDatabase.open(path)
  onCleanup(() => meta.close())
  return { meta, records: meta.streamRecords, path }
}

function finishAt(meta: MetaDatabase, id: string, at: string, streams: StreamStats[]) {
  setSystemTime(new Date(at))
  meta.syncRuns.startRun(id, 'github', SCHEDULER)
  meta.syncRuns.finishRun(id, 'github', {
    ...succeeded(0),
    status: 'partial',
    error: 'issue failed',
    streams,
  })
}

const outcome = (stream: string, status: StreamOutcome, error?: string): StreamStats => ({
  stream,
  status,
  ...(error ? { error } : {}),
  records: 0,
  pages: 0,
  seconds: 0,
})

const needsRepair = (stream: string): StreamStats => ({
  ...outcome(stream, 'failed', 'HTTP 404'),
  failure: 'repair',
})

const recordOf = (meta: MetaDatabase, stream: string) =>
  meta.streamRecords.of().find((record) => record.stream === stream)

const heldOut = (meta: MetaDatabase) =>
  meta.streamRecords
    .of()
    .filter((record) => record.heldOut)
    .map((record) => `${record.sourceId}.${record.stream}`)

describe("a stream's record", () => {
  test('internal stream-record mutators refuse to run outside a transaction (ADR 0009)', async () => {
    const { path, records } = await openMeta()
    const raw = new Sqlite(path)
    onCleanup(() => raw.close())
    expect(() =>
      applyStreamOutcomes(raw, 'github', [outcome('issue', 'succeeded')], '2026-11-01T10:00:00.000Z'),
    ).toThrow('outside a transaction')
    expect(() => forgetSourceStreams(raw, 'github')).toThrow('outside a transaction')
    expect(() => clearSyncedRecords(raw, 'github')).toThrow('outside a transaction')
    expect(() => backfillSyncedRecords(raw, [{ sourceId: 'github', stream: 'issue', records: 5 }])).toThrow(
      'outside a transaction',
    )
    expect(records.of()).toEqual([])
  })

  test('pure helpers compute transitions and transitive left-out streams', () => {
    const initial: StreamRecord = newStreamRecord('github', 'issue')
    const failed = afterOutcome(initial, needsRepair('issue'), '2026-11-01T10:00:00.000Z')
    expect(failed.heldOut).toBe(true)
    const child = afterOutcome(
      newStreamRecord('github', 'comment'),
      { ...outcome('comment', 'skipped'), parent: 'issue' },
      '2026-11-01T10:00:00.000Z',
    )
    expect([...leftOutStreams([failed, child])].sort()).toEqual(['comment', 'issue'])
  })

  test('counts the failures in a row since its last success, and a success clears them', async () => {
    const { meta } = await openMeta()
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [outcome('issue', 'succeeded')])
    finishAt(meta, 'r2', '2026-11-02T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 502')])
    finishAt(meta, 'r3', '2026-11-03T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])

    expect(recordOf(meta, 'issue')).toEqual({
      sourceId: 'github',
      stream: 'issue',
      lastSucceededAt: '2026-11-01T10:00:00.000Z',
      failuresInRow: 2,
      failingSince: '2026-11-02T10:00:00.000Z',
      heldOut: false,
      lastError: 'HTTP 404',
      lastFailure: null,
      skippedUnder: null,
    })

    finishAt(meta, 'r4', '2026-11-04T10:00:00.000Z', [outcome('issue', 'succeeded')])
    expect(recordOf(meta, 'issue')).toEqual({
      ...newStreamRecord('github', 'issue'),
      lastSucceededAt: '2026-11-04T10:00:00.000Z',
    })
  })

  test('is left as it was by a stream skipped, stopped or unread, and none is made for one', async () => {
    const { meta, records } = await openMeta()
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 502')])
    const failing = recordOf(meta, 'issue')
    expect(failing).toBeDefined()

    for (const [i, status] of (['skipped', 'stopped', 'unread'] as const).entries()) {
      finishAt(meta, `r${i + 2}`, `2026-11-0${i + 2}T10:00:00.000Z`, [
        outcome('issue', status),
        outcome('comment', status),
      ])
    }

    expect(records.of()).toEqual([failing!])
  })

  test('is left as it was by an outcome this version does not have, in a run another version left running', async () => {
    const { meta, records, path } = await openMeta()
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 502')])
    const failing = recordOf(meta, 'issue')

    meta.syncRuns.startRun('r2', 'github', SCHEDULER)
    const newer = new Sqlite(path)
    newer.run(`update sync_runs set streams = ? where id = 'r2'`, [
      JSON.stringify([{ ...outcome('issue', 'stopped'), status: 'cancelled' }]),
    ])
    newer.close()
    expect(meta.syncRuns.interruptRunningRuns()).toEqual(['github'])

    expect(records.of()).toEqual([failing!])
  })

  test('names the parent a run skipped it under, past runs that left it out, until a run reads it', async () => {
    const { meta } = await openMeta()
    const skipped = (stream: string, parent: string): StreamStats => ({
      ...outcome(stream, 'skipped', `couldn't read parent "${parent}"`),
      parent,
    })
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [outcome('comment', 'succeeded')])
    finishAt(meta, 'r2', '2026-11-02T10:00:00.000Z', [
      outcome('issue', 'failed', 'HTTP 404'),
      skipped('comment', 'issue'),
    ])
    finishAt(meta, 'r3', '2026-11-03T10:00:00.000Z', [outcome('comment', 'unread')])
    expect(recordOf(meta, 'comment')).toMatchObject({
      lastSucceededAt: '2026-11-01T10:00:00.000Z',
      failuresInRow: 0,
      skippedUnder: 'issue',
    })

    finishAt(meta, 'r4', '2026-11-04T10:00:00.000Z', [outcome('comment', 'failed', 'HTTP 500')])
    expect(recordOf(meta, 'comment')).toMatchObject({ failuresInRow: 1, skippedUnder: null })
  })

  test('is held out once it fails 3 runs in a row with at least a day since the first, immediately on repair, and never on sign_in', async () => {
    const { meta } = await openMeta()
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    finishAt(meta, 'r2', '2026-11-01T11:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    finishAt(meta, 'r3', '2026-11-01T12:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    expect(recordOf(meta, 'issue')).toMatchObject({ failuresInRow: 3, heldOut: false })

    finishAt(meta, 'r4', '2026-11-02T09:59:59.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    expect(recordOf(meta, 'issue')).toMatchObject({ failuresInRow: 4, heldOut: false })
    finishAt(meta, 'r5', '2026-11-02T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    expect(recordOf(meta, 'issue')).toMatchObject({ failuresInRow: 5, heldOut: true })

    finishAt(meta, 'r6', '2026-11-02T11:00:00.000Z', [outcome('issue', 'succeeded')])
    expect(recordOf(meta, 'issue')).toMatchObject({ failuresInRow: 0, heldOut: false })

    finishAt(meta, 'r7', '2026-11-03T10:00:00.000Z', [needsRepair('comment')])
    expect(recordOf(meta, 'comment')).toMatchObject({
      failuresInRow: 1,
      heldOut: true,
      lastFailure: 'repair',
    })

    for (const [i, at] of [
      '2026-11-01T10:00:00.000Z',
      '2026-11-02T10:00:00.000Z',
      '2026-11-03T10:00:00.000Z',
    ].entries()) {
      finishAt(meta, `s${i}`, at, [{ ...outcome('auth', 'failed', 'Sign in again'), failure: 'sign_in' }])
    }
    expect(recordOf(meta, 'auth')).toMatchObject({ failuresInRow: 3, heldOut: false })
  })

  test('keeps its failures in a row and last success once the runs they were counted from are pruned', async () => {
    const { meta, path } = await openMeta()
    finishAt(meta, 'run-0000', '2026-01-01T00:00:00.000Z', [outcome('issue', 'succeeded')])
    for (let i = 1; i <= 1002; i++) {
      const id = `run-${String(i).padStart(4, '0')}`
      finishAt(meta, id, new Date(Date.UTC(2026, 0, 2, 0, i)).toISOString(), [
        outcome('issue', 'succeeded'),
        outcome('comment', 'failed', 'HTTP 404'),
      ])
    }

    const file = new Sqlite(path)
    onCleanup(() => file.close())
    const [kept] = file.query<{ runs: number }, []>('select count(*) as runs from sync_runs').all()
    expect(kept?.runs).toBe(1000)
    expect(recordOf(meta, 'comment')).toMatchObject({
      failuresInRow: 1002,
      failingSince: '2026-01-02T00:01:00.000Z',
      lastSucceededAt: null,
    })
    expect(recordOf(meta, 'issue')).toMatchObject({ lastSucceededAt: '2026-01-02T16:42:00.000Z' })
  })

  test('leftOut, fixed, signedIn, removed, and sourceRuntime.delete manage stream health records', async () => {
    const { meta, records } = await openMeta()
    const skipped = (stream: string, parent: string): StreamStats => ({
      ...outcome(stream, 'skipped'),
      parent,
    })
    finishAt(meta, 'r1', '2026-11-01T10:00:00.000Z', [
      needsRepair('issue'),
      skipped('comment', 'issue'),
      skipped('reaction', 'comment'),
      needsRepair('label'),
      outcome('tag', 'succeeded'),
    ])
    meta.syncRuns.startRun('r2', 'stripe', SCHEDULER)
    meta.syncRuns.finishRun('r2', 'stripe', { ...succeeded(0), streams: [needsRepair('charge')] })

    expect([...records.leftOut('github')].sort()).toEqual(['comment', 'issue', 'label', 'reaction'])
    expect(records.leftOut('stripe')).toEqual(new Set(['charge']))

    records.fixed(['github'], 'issue')
    expect(heldOut(meta)).toEqual(['github.label', 'stripe.charge'])
    expect(recordOf(meta, 'issue')).toMatchObject({ heldOut: false, failuresInRow: 1, lastError: 'HTTP 404' })

    records.signedIn('github')
    expect(heldOut(meta)).toEqual(['stripe.charge'])

    records.removed(['github'], 'tag')
    expect(records.of('github').map((record) => record.stream)).toEqual([
      'comment',
      'issue',
      'label',
      'reaction',
    ])

    meta.sourceRuntime.delete('github')
    expect(records.of().map((record) => record.sourceId)).toEqual(['stripe'])
  })

  test('seeds stream_records from legacy sync_runs when stream_records table is created on open', async () => {
    const dir = await temporaryFolder('etlo-meta-seed-')
    const path = join(dir, 'meta.sqlite')
    const old = MetaDatabase.open(path)
    const legacy = (id: string, at: string, ending: Partial<FinishedRunFields>) => {
      setSystemTime(new Date(at))
      old.syncRuns.startRun(id, 'github', SCHEDULER)
      const streams = [outcome('issue', 'succeeded'), outcome('comment', 'succeeded')]
      old.syncRuns.finishRun(id, 'github', { ...succeeded(0), streams, ...ending })
    }
    legacy('r1', '2026-11-01T10:00:00.000Z', { status: 'succeeded' })
    legacy('r2', '2026-11-02T10:00:00.000Z', { status: 'failed', error: 'streams.comment: HTTP 404' })
    const noRows = 'streams.comment needs repair: no rows'
    legacy('r3', '2026-11-03T10:00:00.000Z', { status: 'failed', error: noRows, failure: 'repair' })
    legacy('r4', '2026-11-04T10:00:00.000Z', { status: 'stopped' })
    old.close()

    const file = new Sqlite(path)
    file.exec('drop table stream_records')
    file.exec(
      `update sync_runs set streams =
         (select json_group_array(json_remove(s.value, '$.status')) from json_each(sync_runs.streams) s)`,
    )
    file.close()

    const reopened = MetaDatabase.open(path)
    onCleanup(() => reopened.close())
    expect(reopened.streamRecords.of()).toEqual([
      {
        ...newStreamRecord('github', 'comment'),
        lastSucceededAt: '2026-11-01T10:00:00.000Z',
        failuresInRow: 2,
        failingSince: '2026-11-02T10:00:00.000Z',
        heldOut: true,
        lastError: noRows,
        lastFailure: 'repair',
      },
      { ...newStreamRecord('github', 'issue'), lastSucceededAt: '2026-11-04T10:00:00.000Z' },
    ])
    expect(reopened.syncRuns.syncRun('github', 'r3')?.streams).toEqual([
      outcome('issue', 'succeeded'),
      { ...outcome('comment', 'failed', noRows), failure: 'repair' },
    ])
    expect(reopened.syncRuns.syncRun('github', 'r4')?.streams?.at(-1)).toEqual(outcome('comment', 'stopped'))
    expect(reopened.syncRuns.lastRunFailedIn('github', 'comment')?.id).toBe('r3')
  })

  test('backfills last_synced_records when upgrading an existing stream_records table without the column', async () => {
    const dir = await temporaryFolder('etlo-meta-backfill-')
    const path = join(dir, 'meta.sqlite')
    const raw = new Sqlite(path, { create: true })
    raw.exec(`
      create table sync_runs (
        id text primary key, source_id text not null, started_by text, started_at text not null,
        finished_at text, status text not null, error text, records integer not null, changed_tables text,
        warnings text, notes text, streams text, change_notes text, synced_connector text, synced_version text,
        peak_memory_bytes integer, failure text);
      create table stream_records (
        source_id text not null, stream text not null, last_succeeded_at text, failures_in_row integer not null,
        failing_since text, held_out integer not null, last_error text, last_failure text, skipped_under text,
        primary key (source_id, stream));
    `)
    raw
      .query(
        `insert into sync_runs (id, source_id, started_at, finished_at, status, records, streams)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'r1',
        'github',
        '2026-11-01T10:00:00.000Z',
        '2026-11-01T10:01:00.000Z',
        'succeeded',
        42,
        JSON.stringify([{ stream: 'issue', status: 'succeeded', records: 42, pages: 1, seconds: 1 }]),
      )
    raw
      .query(
        `insert into stream_records (source_id, stream, last_succeeded_at, failures_in_row, held_out)
         values ('github', 'issue', '2026-11-01T10:01:00.000Z', 0, 0)`,
      )
      .run()
    raw.close()

    const reopened = MetaDatabase.open(path)
    onCleanup(() => reopened.close())
    expect(reopened.streamRecords.lastSyncedRecords('github')).toEqual(new Map([['issue', 42]]))
  })

  test('a failed upgrade rolls back stream_records creation so the next open still seeds stream history', async () => {
    const dir = await temporaryFolder('etlo-meta-upgrade-rollback-')
    const path = join(dir, 'meta.sqlite')
    const raw = new Sqlite(path, { create: true })
    raw.exec(`
      create table sync_runs (
        id text primary key, source_id text not null, started_by text, started_at text not null,
        finished_at text, status text not null, error text, records integer not null, changed_tables text,
        warnings text, notes text, streams text, change_notes text, synced_connector text, synced_version text);
    `)
    raw
      .query(
        `insert into sync_runs (id, source_id, started_at, finished_at, status, records, streams)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'r1',
        'github',
        '2026-11-01T10:00:00.000Z',
        '2026-11-01T10:01:00.000Z',
        'failed',
        0,
        JSON.stringify([
          {
            stream: 'issue',
            status: 'failed',
            failure: 'repair',
            error: 'missing key',
            records: 0,
            pages: 1,
            seconds: 1,
          },
        ]),
      )
    raw
      .query(
        `insert into sync_runs (id, source_id, started_at, finished_at, status, records, streams)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('r2', 'github', '2026-11-01T11:00:00.000Z', '2026-11-01T11:01:00.000Z', 'failed', 0, '{corrupt')
    raw.close()

    expect(() => MetaDatabase.open(path)).toThrow()

    const repair = new Sqlite(path)
    const tableAfterFailure = repair
      .query(`select 1 from sqlite_master where type = 'table' and name = 'stream_records'`)
      .get()
    expect(tableAfterFailure).toBeNull()
    repair.query(`delete from sync_runs where id = 'r2'`).run()
    repair.close()

    const reopened = MetaDatabase.open(path)
    onCleanup(() => reopened.close())
    expect(reopened.streamRecords.of('github')).toEqual([
      expect.objectContaining({ stream: 'issue', heldOut: true, lastFailure: 'repair' }),
    ])
  })
})
