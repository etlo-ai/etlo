import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import { normalizeStream, type ReadMessage, type StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { cleanup, connectorContext, duckdbOf, owner, testStreamSync } from '../testing/harness.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import {
  connector,
  feed,
  issueRows,
  issues,
  labelRows,
  openWith,
  records,
  sync,
  syncBounded,
} from './landing-fixtures.ts'

afterEach(cleanup)

describe('deletes found by a full read', () => {
  const three = [
    { repository: 'acme/api', number: 1, title: 'One' },
    { repository: 'acme/api', number: 2, title: 'Two' },
    { repository: 'acme/api', number: 3, title: 'Three' },
  ]

  test('a snapshot with a key merges, marks rows it no longer sees deleted, and revives them when they return', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    await sync(engine, records([three[0]!, three[2]!]))
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One',
      'acme/api#2 Two (deleted)',
      'acme/api#3 Three',
    ])

    await sync(engine, records(three))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])
  })

  test('a full read that fails marks nothing deleted', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    feed.fail = true
    const failed = await sync(engine, records([three[0]!]))
    expect(failed.status).toBe('failed')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])
  })

  test('a parent marked deleted loses its items; one that comes back brings them again', async () => {
    const engine = await openWith(issues('snapshot'))
    const labelled = [
      { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] },
      { repository: 'acme/api', number: 2, title: 'Two', labels: ['docs', 'p1'] },
    ]
    await sync(engine, records(labelled))
    await sync(engine, records([labelled[0]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two (deleted)'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])

    await sync(engine, records(labelled))
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#2 docs', 'acme/api#2 p1'])
  })

  test('a full read that returns nothing marks nothing deleted, and the run says why', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    const empty = await sync(engine, records([]))
    expect(empty.status).toBe('succeeded')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])
    expect(empty.warnings).toHaveLength(1)
    expect(empty.warnings[0]).toContain('issue: the full read returned no live records')
    expect(empty.warnings[0]).toContain('scopes')
  })

  test('a row whose key is null is seen like any other: never marked deleted, never doubled', async () => {
    const engine = await openWith(issues('snapshot'))
    const read = records([
      three[0]!,
      { repository: 'acme/api', number: null as unknown as number, title: 'Draft' },
    ])
    await sync(engine, read)
    await sync(engine, read)
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#null Draft'])
  })

  test('a stopped full read marks nothing deleted, even after it committed', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    const controller = new AbortController()
    const ctx = { ...connectorContext(), signal: controller.signal }
    feed.messages = [
      records([{ ...three[0]!, title: 'One, edited' }]),
      { type: 'checkpoint', state: { page: 1 } },
    ]
    feed.hang = true
    const stopped = testStreamSync(
      engine,
      { stream: feed.stream, mode: 'merge' },
      { connector, ctx, tuning: { commit: { bytes: 0 } } },
    )
    const run = stopped.sync()
    await feed.hanging.promise
    controller.abort('stopped')
    await expect(run).rejects.toBeDefined()
    expect(await issueRows(engine)).toEqual(['acme/api#1 One, edited', 'acme/api#2 Two', 'acme/api#3 Three'])
  })

  test('a full read stopped while it waits for the connector, which then ends without an error, marks nothing deleted', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    const controller = new AbortController()
    const ctx = { ...connectorContext(), signal: controller.signal }
    const waiting = Promise.withResolvers<void>()
    const endsOnStop: typeof connector = {
      ...connector,
      async *read(readCtx) {
        yield records([three[0]!])
        const stopped = new Promise((resolve) =>
          readCtx.signal.addEventListener('abort', resolve, { once: true }),
        )
        waiting.resolve()
        await stopped
      },
    }
    const run = testStreamSync(
      engine,
      { stream: feed.stream, mode: 'merge' },
      { connector: endsOnStop, ctx },
    ).sync()
    await waiting.promise
    controller.abort('stopped')
    await expect(run).rejects.toBeDefined()
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])
  })

  test('after a crash between a commit and complete(), the next full read reconciles from its own keys', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(three))
    const destination = new DuckDBDestination(duckdbOf(engine))
    const layout = normalizeStream(feed.stream)
    const options = {
      namespace: 'test',
      mode: 'merge',
      deletes: 'mark',
      fullRead: true,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    } as const
    const crashed = await destination.openStream(layout, options)
    await crashed.write([{ repository: 'acme/api', number: 2, title: 'Two' }])
    await crashed.commit()
    const next = await destination.openStream(layout, options)
    await next.write([{ repository: 'acme/api', number: 1, title: 'One' }])
    await next.commit()
    await next.complete()
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One',
      'acme/api#2 Two (deleted)',
      'acme/api#3 Three (deleted)',
    ])
  })

  test('an incremental read never marks deletes: it only sees what changed', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records(three))
    await sync(engine, records([three[0]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two', 'acme/api#3 Three'])
  })
})

describe('a snapshot finished across several runs', () => {
  const issue = (number: number, title = `Issue ${number}`) => ({ repository: 'acme/api', number, title })
  const upTo = (number: number) => ({ type: 'checkpoint', state: { after: number } }) as const

  test('resumes at its last checkpoint and, once complete, marks deleted exactly the rows the source no longer holds', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3), issue(4)]))

    feed.fail = true
    const cut = await sync(engine, records([issue(1, 'One, edited')]), upTo(1))
    expect(cut.status).toBe('failed')
    feed.fail = false
    const resumed = await sync(engine, records([issue(3), issue(5)]), upTo(5))
    expect(feed.state).toEqual({ after: 1 })
    expect(resumed.status).toBe('succeeded')
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
      'acme/api#4 Issue 4 (deleted)',
      'acme/api#5 Issue 5',
    ])

    await sync(engine, records([issue(1), issue(3), issue(5)]))
    expect(feed.state).toBeUndefined()
  })

  test('one the app closed on after a committed checkpoint resumes there, its earlier rows still counted as seen', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3)]))
    const destination = new DuckDBDestination(duckdbOf(engine))
    const options = {
      namespace: 'test',
      mode: 'merge',
      deletes: 'mark',
      fullRead: true,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    } as const
    const closedOn = await destination.openStream(normalizeStream(feed.stream), options)
    await closedOn.write([issue(1)])
    await closedOn.commit({ after: 1 })

    await sync(engine, records([issue(3)]), upTo(3))
    expect(feed.state).toEqual({ after: 1 })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])
  })

  const pastTheCheckpoint = [
    records([issue(1), issue(2)]),
    upTo(2),
    records([issue(3), issue(4, 'Four, edited'), issue(5)]),
  ]

  const afterLosingFour = [
    'acme/api#1 Issue 1',
    'acme/api#2 Issue 2',
    'acme/api#3 Issue 3',
    'acme/api#4 Issue 4 (deleted)',
    'acme/api#5 Issue 5',
    'acme/api#6 Issue 6 (deleted)',
  ]

  test('one that failed after rows past its checkpoint reached the stage resumes at the checkpoint, and marks deleted a row past it the source lost since', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3), issue(4), issue(5), issue(6)]))
    feed.messages = pastTheCheckpoint
    feed.fail = true
    const tuning = { batch: { maxRecords: 2 }, commit: { bytes: Infinity, intervalMs: Infinity } }
    const cut = testStreamSync(engine, { stream: feed.stream, mode: 'merge' }, { connector, tuning }).sync()
    await expect(cut).rejects.toThrow('connection reset')
    feed.fail = false

    await sync(engine, records([issue(3), issue(5)]), upTo(5))
    expect(feed.state).toEqual({ after: 2 })
    expect(await issueRows(engine)).toEqual(afterLosingFour)
  })

  test('one stopped by the user while rows past its checkpoint wait unsent marks deleted a row past it the source lost since', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3), issue(4), issue(5), issue(6)]))
    const controller = new AbortController()
    const ctx = { ...connectorContext(), signal: controller.signal }
    feed.messages = pastTheCheckpoint
    feed.hang = true
    const tuning = { commit: { bytes: Infinity, intervalMs: Infinity } }
    const run = testStreamSync(
      engine,
      { stream: feed.stream, mode: 'merge' },
      { connector, ctx, tuning },
    ).sync()
    await feed.hanging.promise
    controller.abort('stopped')
    await expect(run).rejects.toBeDefined()
    feed.hang = false

    await sync(engine, records([issue(3), issue(5)]), upTo(5))
    expect(feed.state).toEqual({ after: 2 })
    expect(await issueRows(engine)).toEqual(afterLosingFour)
  })

  test('one that committed rows past its checkpoint as they piled up marks deleted a row among them the source lost since', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3), issue(4), issue(5), issue(6)]))
    feed.messages = pastTheCheckpoint
    feed.fail = true
    const tuning = { batch: { maxRecords: 2 }, commit: { bytes: 0 } }
    const cut = testStreamSync(engine, { stream: feed.stream, mode: 'merge' }, { connector, tuning }).sync()
    await expect(cut).rejects.toThrow('connection reset')
    feed.fail = false

    await sync(engine, records([issue(3), issue(5)]), upTo(5))
    expect(feed.state).toEqual({ after: 2 })
    expect(await issueRows(engine)).toEqual(afterLosingFour)
  })

  test('one whose key changed since it stopped reads again from nothing', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2)]))
    feed.fail = true
    await sync(engine, records([issue(1)]), upTo(1))
    feed.fail = false

    feed.stream = issues('snapshot', ['number'])
    await sync(engine, records([issue(1)]), upTo(1))
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual(['acme/api#1 Issue 1', 'acme/api#2 Issue 2 (deleted)'])
  })

  test('one stopped by the user after a checkpoint resumes there', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records([issue(1), issue(2), issue(3)]))
    const controller = new AbortController()
    const ctx = { ...connectorContext(), signal: controller.signal }
    feed.messages = [records([issue(1)]), upTo(1)]
    feed.hang = true
    const run = testStreamSync(engine, { stream: feed.stream, mode: 'merge' }, { connector, ctx }).sync()
    await feed.hanging.promise
    controller.abort('stopped')
    await expect(run).rejects.toBeDefined()
    feed.hang = false

    await sync(engine, records([issue(3)]), upTo(3))
    expect(feed.state).toEqual({ after: 1 })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])
  })
})

describe('unseen rows marked deleted in buckets of keys', () => {
  const bounds = { keysPerBucket: 1 }
  const four = [1, 2, 3, 4].map((number) => ({
    repository: 'acme/api',
    number,
    title: `Issue ${number}`,
    labels: [`label ${number}`],
  }))
  const seenTwo = records([four[0]!, four[2]!])

  test('merge marks only the rows the read did not see, and drops only their items', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(four))
    await syncBounded(engine, 'merge', bounds, seenTwo)
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
      'acme/api#4 Issue 4 (deleted)',
    ])
    expect(await labelRows(engine)).toEqual(['acme/api#1 label 1', 'acme/api#3 label 3'])
  })

  test('append_history gives only the unseen keys a deleted version', async () => {
    const engine = await openWith(issues('snapshot'), 'append_history')
    await sync(engine, records(four))
    await syncBounded(engine, 'append_history', bounds, seenTwo)
    const db = duckdbOf(engine)
    expect(await db.rows(`select number::int as n from test.issue__current order by n`)).toEqual([
      { n: 1 },
      { n: 3 },
    ])
    expect(
      await db.rows(`select number::int as n from test.issue where _active and _deleted order by n`),
    ).toEqual([{ n: 2 }, { n: 4 }])
    expect(await db.rows(`select count(*)::int as n from test.issue`)).toEqual([{ n: 6 }])
  })

  test('a key the live table holds as a type no connector declares is still matched, not marked deleted', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(four))
    await duckdbOf(engine).write((conn) => conn.run(`alter table test.issue alter number type DECIMAL(18,3)`))
    await syncBounded(engine, 'merge', bounds, records(four))
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
      'acme/api#4 Issue 4',
    ])
  })
})

describe('an incremental stream read by snapshot on a schedule', () => {
  const DAY_MS = 24 * 60 * 60 * 1000
  const START_MS = Date.parse('2026-03-02T09:00:00Z')
  const weekly = (): StreamSchema => ({ ...issues('incremental'), snapshotEveryDays: 7 })
  const issue = (number: number, title = `Issue ${number}`) => ({ repository: 'acme/api', number, title })
  const cursorAt = (number: number) => ({ type: 'checkpoint', state: { cursor: number } }) as const
  const notes = async (engine: Engine) => (await engine.syncHistory(owner, 'test', 1))[0]?.notes ?? []
  const onDay = (day: number) => setSystemTime(START_MS + day * DAY_MS)

  beforeEach(() => onDay(0))

  test('is read by snapshot once its last one is older than its setting, marking the rows the source no longer holds deleted, and the cursor carries on from it', async () => {
    const engine = await openWith(weekly())
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))
    expect(await notes(engine)).toEqual([])

    onDay(6)
    await sync(engine, records([issue(1, 'One, edited')]), cursorAt(4))
    expect(feed.state).toEqual({ cursor: 3 })

    onDay(7)
    const due = await sync(engine, records([issue(1, 'One, edited'), issue(3, 'Three, missed')]), cursorAt(5))
    expect(due.status).toBe('succeeded')
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Three, missed',
    ])
    expect(await notes(engine)).toContain(
      'issue: read in full, as its last full read completed 7 days ago and it is read in full every 7 days, so ' +
        'rows no longer in the source are marked deleted and rows the cursor missed are read again.',
    )

    onDay(8)
    await sync(engine, records([]))
    expect(feed.state).toEqual({ cursor: 5 })
    expect(await notes(engine)).toEqual([])
  })

  test('one that is due and fails leaves the table as it was, and the next sync reads by snapshot again', async () => {
    const engine = await openWith(weekly())
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))

    onDay(9)
    feed.fail = true
    const failed = await sync(engine, records([issue(1, 'One, edited')]))
    expect(failed.status).toBe('failed')
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])

    feed.fail = false
    await sync(engine, records([issue(1), issue(3)]), cursorAt(4))
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])
    await sync(engine, records([]))
    expect(feed.state).toEqual({ cursor: 4 })
  })

  test('one cut after a checkpoint carries on from it, its earlier rows still counted as seen', async () => {
    const engine = await openWith(weekly())
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))

    onDay(9)
    feed.fail = true
    await sync(engine, records([issue(1)]), { type: 'checkpoint', state: { snapshotAfter: 1 } })
    feed.fail = false
    await sync(engine, records([issue(3)]), cursorAt(4))
    expect(feed.state).toEqual({ snapshotAfter: 1 })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])
  })

  test('one that failed after rows past its checkpoint reached the stage commits what the checkpoint covers and carries on from it', async () => {
    const engine = await openWith(weekly())
    await sync(engine, records([issue(1), issue(2), issue(3), issue(4)]), cursorAt(4))

    onDay(9)
    feed.messages = [
      records([issue(1, 'One, edited'), issue(2)]),
      { type: 'checkpoint', state: { snapshotAfter: 2 } },
      records([issue(3, 'Three, edited'), issue(4)]),
    ]
    feed.fail = true
    const tuning = { batch: { maxRecords: 2 }, commit: { bytes: Infinity, intervalMs: Infinity } }
    const cut = testStreamSync(engine, { stream: feed.stream, mode: 'merge' }, { connector, tuning }).sync()
    await expect(cut).rejects.toThrow('connection reset')
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
      'acme/api#4 Issue 4',
    ])

    feed.fail = false
    await sync(engine, records([issue(3)]), cursorAt(5))
    expect(feed.state).toEqual({ snapshotAfter: 2 })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
      'acme/api#4 Issue 4 (deleted)',
    ])
  })

  test('turned off after one was cut, the keys it saw are not taken for a later one', async () => {
    const engine = await openWith(weekly())
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))

    onDay(9)
    feed.fail = true
    await sync(engine, records([issue(1)]), { type: 'checkpoint', state: { snapshotAfter: 1 } })
    feed.fail = false
    feed.stream = issues('incremental')
    await sync(engine, records([issue(2), issue(3)]), cursorAt(5))

    feed.stream = weekly()
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(5))
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])
  })
})

describe('a stream resynced from scratch', () => {
  const issue = (number: number, title = `Issue ${number}`) => ({ repository: 'acme/api', number, title })
  const cursorAt = (number: number) => ({ type: 'checkpoint', state: { cursor: number } }) as const
  const notes = async (engine: Engine) => (await engine.syncHistory(owner, 'test', 1))[0]?.notes ?? []
  const RESYNC_NOTE =
    'issue: read in full from its start, as a resync was asked, so rows no longer in the source are marked ' +
    'deleted and records before its cursor are read again.'

  async function resync(engine: Engine, ...messages: ReadMessage[]) {
    feed.messages = messages
    expect(await engine.resync(owner, 'test', { stream: 'issue' })).toEqual({ streams: ['issue'] })
    return engine.sync(owner, 'test')
  }

  test('with a saved cursor is read from its start, landing the records before the cursor it never held', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([issue(3)]), cursorAt(3))

    const resynced = await resync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))
    expect(resynced.status).toBe('succeeded')
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])
    expect(await notes(engine)).toContain(RESYNC_NOTE)

    await sync(engine, records([]))
    expect(feed.state).toEqual({ cursor: 3 })
    expect(await notes(engine)).toEqual([])
  })

  test('in merge keeps the rows while it reads, and marks deleted a row it did not return once it completes', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))

    feed.messages = [records([issue(1, 'One, edited'), issue(3)]), cursorAt(3)]
    feed.hang = true
    await engine.resync(owner, 'test', { stream: 'issue' })
    await feed.hanging.promise
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])
    feed.hang = false
    await engine.stopSync(owner, 'test')
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])

    await sync(engine, records([]))
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 One, edited',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])
  })

  test('of a stream whose only sync so far was stopped is taken, since that run read it', async () => {
    const engine = await openWith(issues('incremental'))
    feed.messages = [records([issue(1)]), cursorAt(1)]
    feed.hang = true
    const stopped = engine.sync(owner, 'test')
    await feed.hanging.promise
    feed.hang = false
    await engine.stopSync(owner, 'test')
    await stopped

    feed.messages = [records([issue(1)]), cursorAt(1)]
    expect(await engine.resync(owner, 'test', { stream: 'issue' })).toEqual({ streams: ['issue'] })
    await engine.sync(owner, 'test')
  })

  test('that fails part-way is read whole by the next sync, from its own checkpoint and never the cursor it dropped', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([issue(1), issue(2), issue(3)]), cursorAt(3))

    feed.fail = true
    const failed = await resync(engine, records([issue(1)]), {
      type: 'checkpoint',
      state: { resyncAfter: 1 },
    })
    expect(failed.status).toBe('failed')
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2',
      'acme/api#3 Issue 3',
    ])

    feed.fail = false
    await sync(engine, records([issue(3)]), cursorAt(4))
    expect(feed.state).toEqual({ resyncAfter: 1 })
    expect(await notes(engine)).toContain(RESYNC_NOTE)
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Issue 1',
      'acme/api#2 Issue 2 (deleted)',
      'acme/api#3 Issue 3',
    ])

    await sync(engine, records([]))
    expect(feed.state).toEqual({ cursor: 4 })
    expect(await notes(engine)).toEqual([])
  })

  test('that fails before its first checkpoint is read from its start again by the next sync', async () => {
    const engine = await openWith(issues('incremental'))
    await sync(engine, records([issue(1), issue(2)]), cursorAt(2))

    feed.fail = true
    expect((await resync(engine, records([issue(1)]))).status).toBe('failed')
    feed.fail = false
    await sync(engine, records([issue(1)]), cursorAt(2))
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual(['acme/api#1 Issue 1', 'acme/api#2 Issue 2 (deleted)'])
  })

  test('in append is read from its start and lands the records it did not hold, marking nothing deleted', async () => {
    const engine = await openWith(issues('incremental'), 'append')
    await sync(engine, records([issue(2)]), cursorAt(2))

    await resync(engine, records([issue(1)]), cursorAt(2))
    expect(feed.state).toBeUndefined()
    expect(await issueRows(engine)).toEqual(['acme/api#1 Issue 1', 'acme/api#2 Issue 2'])
    await sync(engine, records([]))
    expect(feed.state).toEqual({ cursor: 2 })
  })
})
