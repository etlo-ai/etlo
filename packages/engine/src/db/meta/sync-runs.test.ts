import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { join } from 'node:path'
import type { StreamOutcome, StreamStats } from '../../shared/types.ts'
import {
  cleanup,
  inProcess,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  principal,
  temporaryFolder,
  workspaceOf,
} from '../../testing/harness.ts'
import { oneRowConnector } from '../../testing/sync-reset.ts'
import { MetaDatabase, SCHEDULER, type FinishedRunFields } from './index.ts'

afterEach(cleanup)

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
  const dir = await temporaryFolder('etlo-meta-runs-')
  const path = join(dir, 'meta.sqlite')
  const meta = MetaDatabase.open(path)
  onCleanup(() => meta.close())
  return { meta, path }
}

const outcome = (stream: string, status: StreamOutcome, error?: string): StreamStats => ({
  stream,
  status,
  ...(error ? { error } : {}),
  records: 0,
  pages: 0,
  seconds: 0,
})

test('metaOf reads the engine database and sync runs record who started them', async () => {
  const engine = await openTestEngine(inProcess([oneRowConnector('fast')]))
  await workspaceOf(engine).saveSource({
    id: 'fast',
    name: 'Fast',
    connector: 'fast',
    config: {},
    schedule: { everyMinutes: 60 },
  })
  const meta = metaOf(engine)

  await engine['syncs'].scheduleTick()
  await engine.sync(owner, 'fast')
  let [run] = meta.syncRuns.latestRuns()
  expect(run).toMatchObject({ sourceId: 'fast', status: 'succeeded', startedBy: SCHEDULER })

  const ada = principal('admin')
  ada.subject = { id: 'ada', name: 'Ada' }
  await engine.sync(ada, 'fast')
  ;[run] = meta.syncRuns.latestRuns()
  expect(run).toMatchObject({ sourceId: 'fast', status: 'succeeded', startedBy: 'ada' })

  const [status] = await engine.sourceStatuses(owner)
  expect(status!.lastRun).toMatchObject({ startedBy: 'ada' })
})

describe('the latest run of each source', () => {
  afterEach(() => setSystemTime())

  test('is the newest finished run, past a running one and per source', async () => {
    const { meta } = await openMeta()
    for (const [id, source, at] of [
      ['d1', 'deals', '2026-11-01T10:00:00.000Z'],
      ['c1', 'calls', '2026-11-01T10:05:00.000Z'],
      ['d2', 'deals', '2026-11-01T11:00:00.000Z'],
    ] as const) {
      setSystemTime(new Date(at))
      meta.syncRuns.startRun(id, source, 'ada')
      meta.syncRuns.finishRun(id, source, succeeded(1))
    }
    meta.syncRuns.startRun('d3', 'deals', 'ada')

    const latest = meta.syncRuns.latestRuns()
    expect(latest.map((run) => run.id).sort()).toEqual(['c1', 'd2'])
    expect(meta.syncRuns.latestRunStartedAt()).toEqual(
      new Map([
        ['calls', '2026-11-01T10:05:00.000Z'],
        ['deals', '2026-11-01T11:00:00.000Z'],
      ]),
    )
  })

  test('of two runs of one source started in the same millisecond, the later started is the latest and heads its history', async () => {
    const { meta } = await openMeta()
    setSystemTime(new Date('2026-11-01T10:00:00.000Z'))
    for (const id of ['r-later-in-the-alphabet', 'r-a-started-second']) {
      meta.syncRuns.startRun(id, 'deals', 'ada')
      meta.syncRuns.finishRun(id, 'deals', succeeded(1))
    }

    expect(meta.syncRuns.latestRuns().map((run) => run.id)).toEqual(['r-a-started-second'])
    expect(meta.syncRuns.finishedRuns('deals', 2).map((run) => run.id)).toEqual([
      'r-a-started-second',
      'r-later-in-the-alphabet',
    ])
  })

  test('an existing meta.sqlite gains missing indexes when reopened', async () => {
    const { meta, path } = await openMeta()
    meta.close()
    const older = new Sqlite(path)
    older.run('drop index sync_runs_latest')
    older.close()

    MetaDatabase.open(path).close()
    const reopened = new Sqlite(path)
    const indexes = reopened.query(`select name from pragma_index_list('sync_runs')`).all() as {
      name: string
    }[]
    reopened.close()
    expect(indexes.map((index) => index.name)).toContain('sync_runs_latest')
  })
})

test('interrupting running runs records pending rechecks and clears them on demand', async () => {
  const { meta } = await openMeta()
  meta.syncRuns.startRun('r1', 'calls', 'ada')
  meta.syncRuns.finishRun('r1', 'calls', succeeded(1))
  meta.syncRuns.startRun('r2', 'deals', 'ada')
  meta.syncRuns.startRun('r3', 'notes', SCHEDULER)

  expect(meta.syncRuns.interruptRunningRuns()).toEqual(['deals', 'notes'])
  expect(meta.syncRuns.interruptRunningRuns()).toEqual(['deals', 'notes'])
  meta.syncRuns.clearPendingRecheck('deals')
  expect(meta.syncRuns.interruptRunningRuns()).toEqual(['notes'])
  meta.syncRuns.clearPendingRecheck('notes')
  expect(meta.syncRuns.interruptRunningRuns()).toEqual([])
})

test('a run cut off keeps the streams it had reached, and their records move on by the ones that ended', async () => {
  const { meta } = await openMeta()
  meta.syncRuns.startRun('r1', 'github', SCHEDULER)
  meta.syncRuns.saveRunStreams('r1', [outcome('issue', 'stopped'), outcome('pull', 'unread')])
  const reached = [
    outcome('issue', 'failed', 'HTTP 404'),
    outcome('pull', 'stopped'),
    outcome('tag', 'unread'),
  ]
  meta.syncRuns.saveRunStreams('r1', reached)

  expect(meta.syncRuns.interruptRunningRuns()).toEqual(['github'])

  const run = meta.syncRuns.syncRun('github', 'r1')
  expect(run).toMatchObject({ status: 'interrupted', streams: reached })
  expect(meta.streamRecords.of('github')).toEqual([
    expect.objectContaining({ stream: 'issue', failuresInRow: 1, lastError: 'HTTP 404' }),
  ])
  meta.syncRuns.saveRunStreams('r1', [])
  expect(meta.syncRuns.syncRun('github', 'r1')?.streams).toEqual(reached)
})

test("a run's warnings, notes and per-stream stats are stored with it, and empty lists as null", async () => {
  const { meta } = await openMeta()
  const streams = [
    { stream: 'issue', status: 'succeeded' as const, records: 40, pages: 2, seconds: 1.5 },
    { stream: 'pull_request', status: 'succeeded' as const, records: 45, pages: 120, seconds: 410.2 },
  ]
  meta.syncRuns.startRun('r1', 'github', 'ada')
  meta.syncRuns.finishRun('r1', 'github', {
    ...succeeded(85),
    warnings: [],
    notes: ["pull_request: records aren't in descending updated_at order"],
    streams,
  })

  const [run] = meta.syncRuns.latestRuns()
  expect(run).toMatchObject({
    warnings: null,
    notes: ["pull_request: records aren't in descending updated_at order"],
    streams,
  })
})

test('unknown or non-string stored stream outcomes read as unread', async () => {
  const { meta, path } = await openMeta()
  const issue = { stream: 'issue', status: 'succeeded' as const, records: 40, pages: 2, seconds: 1.5 }
  const pull = { stream: 'pull_request', records: 0, pages: 0, seconds: 0 }
  meta.syncRuns.startRun('r1', 'github', 'ada')
  meta.syncRuns.finishRun('r1', 'github', { ...succeeded(40), streams: [issue] })
  const raw = new Sqlite(path)
  onCleanup(() => raw.close())
  raw.run(`update sync_runs set streams = ? where id = 'r1'`, [
    JSON.stringify([issue, { ...pull, status: 'deferred' }]),
  ])
  expect(meta.syncRuns.syncRun('github', 'r1')?.streams).toEqual([issue, { ...pull, status: 'unread' }])

  raw.run(`update sync_runs set streams = ? where id = 'r1'`, [
    JSON.stringify([{ ...pull, status: ['succeeded'] }]),
  ])
  expect(meta.syncRuns.syncRun('github', 'r1')?.streams).toEqual([{ ...pull, status: 'unread' }])
})

test('a workspace from before peak_memory_bytes and failure were kept gains both columns on open', async () => {
  const dir = await temporaryFolder('etlo-meta-upgrade-')
  const path = join(dir, 'meta.sqlite')
  const old = new Sqlite(path, { create: true })
  old.exec(`create table sync_runs (
    id text primary key, source_id text not null, started_by text, started_at text not null,
    finished_at text, status text not null, error text, records integer not null, changed_tables text,
    warnings text, notes text, streams text, change_notes text, synced_connector text, synced_version text)`)
  old.exec(`insert into sync_runs (id, source_id, started_at, finished_at, status, records)
    values ('old', 'github', '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z', 'succeeded', 3)`)
  old.close()

  const reopened = MetaDatabase.open(path)
  onCleanup(() => reopened.close())
  expect(reopened.syncRuns.latestRuns()[0]).toMatchObject({ id: 'old', peakMemoryBytes: null, failure: null })
  reopened.syncRuns.startRun('new', 'github', 'ada')
  reopened.syncRuns.finishRun('new', 'github', { ...succeeded(1), peakMemoryBytes: 64 * 1024 ** 2 })
  expect(reopened.syncRuns.finishedRuns('github', 1)[0]).toMatchObject({
    id: 'new',
    peakMemoryBytes: 64 * 1024 ** 2,
  })
})

test("finishing a run keeps its source's latest 1,000 runs and preserves the latest succeeded or partial run past 1,000 failures", async () => {
  const { meta, path } = await openMeta()
  const issue = { stream: 'issue', status: 'succeeded' as const, records: 1, pages: 1, seconds: 1 }
  meta.syncRuns.startRun('other', 'deals', 'ada')
  meta.syncRuns.finishRun('other', 'deals', succeeded(1))
  meta.syncRuns.startRun('run-0000', 'github', SCHEDULER)
  meta.syncRuns.finishRun('run-0000', 'github', { ...succeeded(1), streams: [issue] })
  meta.syncRuns.startRun('p-0000', 'stripe', SCHEDULER)
  meta.syncRuns.finishRun('p-0000', 'stripe', { ...succeeded(1), status: 'partial', error: 'HTTP 404' })

  const failed = { ...succeeded(0), status: 'failed' as const, error: 'HTTP 401' }
  for (let i = 1; i <= 1002; i++) {
    const id = `run-${String(i).padStart(4, '0')}`
    meta.syncRuns.startRun(id, 'github', SCHEDULER)
    meta.syncRuns.finishRun(id, 'github', failed)
    meta.syncRuns.startRun(`p-${String(i).padStart(4, '0')}`, 'stripe', SCHEDULER)
    meta.syncRuns.finishRun(`p-${String(i).padStart(4, '0')}`, 'stripe', failed)
  }

  const file = new Sqlite(path)
  onCleanup(() => file.close())
  const githubCount = file
    .query<{ count: number }, []>(`select count(*) as count from sync_runs where source_id = 'github'`)
    .get()
  expect(githubCount?.count).toBe(1001)
  const githubKept = file
    .query<{ id: string }, []>(`select id from sync_runs where source_id = 'github' order by id limit 2`)
    .all()
    .map((row) => row.id)
  expect(githubKept).toEqual(['run-0000', 'run-0003'])
  expect(meta.streamRecords.lastSyncedRecords('github')).toEqual(new Map([['issue', 1]]))
  expect(meta.syncRuns.finishedRuns('deals', 10).map((run) => run.id)).toEqual(['other'])

  const stripeOldest = file
    .query<{ id: string }, []>(`select id from sync_runs where source_id = 'stripe' order by id limit 1`)
    .get()
  expect(stripeOldest?.id).toBe('p-0000')

  for (let i = 1; i <= 1003; i++) {
    const id = `ok-${String(i).padStart(4, '0')}`
    meta.syncRuns.startRun(id, 'linear', SCHEDULER)
    meta.syncRuns.finishRun(id, 'linear', succeeded(1))
  }
  const linearSummary = file
    .query<{ count: number; oldest: string }, []>(
      `select count(*) as count, min(id) as oldest from sync_runs where source_id = 'linear'`,
    )
    .get()
  expect(linearSummary).toEqual({ count: 1000, oldest: 'ok-0004' })
})

test("each stream's expected records come from the latest run it synced in, not from a run where it failed", async () => {
  const { meta } = await openMeta()
  const stats = (stream: string, records: number, status: 'succeeded' | 'failed' | 'skipped') => ({
    stream,
    status,
    records,
    pages: 1,
    seconds: 1,
  })
  meta.syncRuns.startRun('r1', 'github', SCHEDULER)
  meta.syncRuns.finishRun('r1', 'github', {
    ...succeeded(50),
    streams: [stats('issue', 30, 'succeeded'), stats('pull_request_review', 20, 'succeeded')],
  })
  meta.syncRuns.startRun('r2', 'github', SCHEDULER)
  meta.syncRuns.finishRun('r2', 'github', {
    ...succeeded(35),
    status: 'partial',
    error: 'HTTP 404',
    streams: [stats('issue', 35, 'succeeded'), stats('pull_request_review', 0, 'failed')],
  })
  meta.syncRuns.startRun('r3', 'github', SCHEDULER)
  meta.syncRuns.finishRun('r3', 'github', { ...succeeded(0), status: 'failed', error: 'HTTP 401' })

  expect(Object.fromEntries(meta.streamRecords.lastSyncedRecords('github'))).toEqual({
    issue: 35,
    pull_request_review: 20,
  })
})

test('run history, opaque traces, deleteRuns atomicity, and lastRunFailedIn work synchronously', async () => {
  const { meta } = await openMeta()
  for (const id of ['run-1', 'run-2', 'run-3']) {
    meta.syncRuns.startRun(id, 'github', SCHEDULER)
    meta.syncRuns.finishRun(id, 'github', {
      ...succeeded(5),
      streams: [{ stream: 'issue', status: 'succeeded', records: 5, pages: 1, seconds: 1 }],
    })
  }
  meta.syncRuns.startRun('run-4', 'github', SCHEDULER)

  expect(meta.syncRuns.finishedRuns('github', 2).map((run) => run.id)).toEqual(['run-3', 'run-2'])
  expect(meta.syncRuns.syncRun('github', 'run-1')).toMatchObject({ id: 'run-1', status: 'succeeded' })
  expect(meta.syncRuns.syncRun('deals', 'run-1')).toBeUndefined()

  for (let i = 1; i <= 7; i++) {
    meta.syncRuns.saveTrace(`run-${i}`, 'github', { seconds: i, entries: [] })
  }
  meta.syncRuns.saveTrace('other', 'deals', { seconds: 100, entries: [] })
  expect(meta.syncRuns.trace('github')).toEqual({ seconds: 7, entries: [] })
  expect(meta.syncRuns.trace('github', 'run-3')).toEqual({ seconds: 3, entries: [] })
  expect(meta.syncRuns.trace('github', 'run-2')).toBeUndefined()
  expect(meta.syncRuns.trace('github', 'other')).toBeUndefined()
  expect(meta.syncRuns.trace('deals')).toEqual({ seconds: 100, entries: [] })

  meta.syncRuns.deleteRuns('github')
  expect(meta.syncRuns.finishedRuns('github', 10)).toEqual([])
  expect(meta.syncRuns.trace('github')).toBeUndefined()
  expect(meta.streamRecords.lastSyncedRecords('github')).toEqual(new Map())
})

describe("a stream's failed runs", () => {
  afterEach(() => setSystemTime())

  test('names the latest run it failed in, past runs that left it out', async () => {
    const { meta } = await openMeta()
    const finishAt = (id: string, at: string, streams: StreamStats[]) => {
      setSystemTime(new Date(at))
      meta.syncRuns.startRun(id, 'github', SCHEDULER)
      meta.syncRuns.finishRun(id, 'github', { ...succeeded(0), status: 'partial', error: 'failed', streams })
    }
    finishAt('r1', '2026-11-01T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 502')])
    finishAt('r2', '2026-11-02T10:00:00.000Z', [outcome('issue', 'failed', 'HTTP 404')])
    finishAt('r3', '2026-11-03T10:00:00.000Z', [outcome('comment', 'succeeded')])

    expect(meta.syncRuns.lastRunFailedIn('github', 'issue')?.id).toBe('r2')
    expect(meta.syncRuns.lastRunFailedIn('github', 'comment')).toBeUndefined()
    expect(meta.syncRuns.lastRunFailedIn('stripe', 'issue')).toBeUndefined()
  })
})
