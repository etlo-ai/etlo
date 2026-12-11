import { describe, expect, test } from 'bun:test'
import type { StreamStats } from '../shared/types.ts'
import { DEFAULT_RUN_LIMITS } from './limits.ts'
import { NOTHING_READ, RunInProgress, unread } from './run-in-progress.ts'
import type { StreamEnded } from './runner.ts'

const stopped = (stream: string, records = 0): StreamStats => ({
  stream,
  status: 'stopped',
  records,
  pages: records > 0 ? 1 : 0,
  seconds: 0,
})

const synced = (stream: string, records: number): StreamStats => ({
  stream,
  status: 'succeeded',
  records,
  pages: 1,
  seconds: 2,
})

const failed = (stream: string, error: string): StreamStats => ({
  stream,
  status: 'failed',
  error,
  records: 0,
  pages: 1,
  seconds: 1,
})

const ended = (stats: StreamStats, rest: Omit<StreamEnded, 'stats' | 'errorRows'> = {}): StreamEnded => ({
  stats,
  errorRows: 0,
  ...rest,
})

const OPENED = { syncedWith: { connector: 'tracker', version: '2.0.0' }, changeNotes: [] }

const begin = () => new RunInProgress(DEFAULT_RUN_LIMITS)

describe('the run in progress', () => {
  test('lists its streams as they would stand if the run ended now, at every boundary', () => {
    const run = begin()
    expect(run.streams()).toEqual([])

    run.planned(['issue', 'comment', 'label'])
    expect(run.streams()).toEqual([unread('issue'), unread('comment'), unread('label')])

    run.streamStarted('issue')
    expect(run.streams()).toEqual([stopped('issue'), unread('comment'), unread('label')])

    run.streamEnded(ended(synced('issue', 2)))
    expect(run.streams()).toEqual([synced('issue', 2), unread('comment'), unread('label')])

    run.streamStarted('comment')
    expect(run.streams()).toEqual([synced('issue', 2), stopped('comment'), unread('label')])
  })

  test('lists every table a read for the whole source is reading as stopped until each ends', () => {
    const run = begin()
    run.planned(['issue', 'comment', 'label'])
    run.streamStarted('issue')
    run.streamStarted('comment')
    run.streamStarted('label')
    expect(run.streams()).toEqual([stopped('issue'), stopped('comment'), stopped('label')])

    run.streamEnded(ended(synced('issue', 2)))
    expect(run.streams()).toEqual([synced('issue', 2), stopped('comment'), stopped('label')])
    expect(run.readingStreams()).toEqual(['comment', 'label'])
  })

  test('a run that read every planned stream lists each as it ended', () => {
    const run = begin()
    run.planned(['issue', 'comment'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'HTTP 404')))
    run.streamStarted('comment')
    run.streamEnded(ended(synced('comment', 3)))

    expect(run.streams()).toEqual([failed('issue', 'HTTP 404'), synced('comment', 3)])
  })

  test('a stopped run lists the stream it was reading as stopped with what it read, and the rest unread', () => {
    const run = begin()
    run.planned(['issue', 'comment', 'label'])
    run.streamStarted('issue')
    run.streamEnded(ended(synced('issue', 2)))
    run.streamStarted('comment')
    run.streamEnded(ended(stopped('comment', 5)))

    expect(run.streams()).toEqual([synced('issue', 2), stopped('comment', 5), unread('label')])
  })

  test('a run that ended while reading a stream whose ending was never reported lists it as stopped', () => {
    const run = begin()
    run.planned(['issue', 'comment'])
    run.streamStarted('issue')
    run.streamEnded(ended(synced('issue', 2)))
    run.streamStarted('comment')

    expect(run.streams()).toEqual([synced('issue', 2), stopped('comment')])
  })

  test('a run that finished with every planned stream synced succeeded, with what it read summed', () => {
    const run = begin()
    run.opened(OPENED)
    run.planned(['issue', 'comment'])
    run.streamStarted('issue')
    run.streamEnded({ stats: synced('issue', 2), errorRows: 1, warnings: ['issue: left as it was'] })
    run.streamStarted('comment')
    run.streamEnded({ stats: synced('comment', 3), errorRows: 2 })

    expect(run.ended({ kind: 'finished', peakMemoryBytes: 512 })).toEqual({
      status: 'succeeded',
      records: 5,
      errorRows: 3,
      warnings: ['issue: left as it was'],
      notes: [],
      streams: [synced('issue', 2), synced('comment', 3)],
      changedTables: [],
      changeNotes: [],
      syncedWith: { connector: 'tracker', version: '2.0.0' },
      movesSourceOnto: { connector: 'tracker', version: '2.0.0' },
      peakMemoryBytes: 512,
      summary: '5 records read, 3 with bad values, no changes',
      level: 'info',
    })
  })

  test('a run in which some planned streams failed and others synced is partial, naming each failed stream and why', () => {
    const run = begin()
    run.opened(OPENED)
    run.planned(['issue', 'comment', 'label'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'streams.issue: HTTP 404 from /issues')))
    run.streamStarted('comment')
    run.streamEnded(ended(synced('comment', 3)))
    run.streamStarted('label')
    run.streamEnded(ended(failed('label', 'connection reset')))

    const record = run.ended({ kind: 'finished' })
    expect(record).toMatchObject({
      status: 'partial',
      error: 'issue failed: HTTP 404 from /issues; label failed: connection reset',
      records: 3,
      syncedWith: OPENED.syncedWith,
    })
    expect(record).not.toHaveProperty('movesSourceOnto')
  })

  test('a run in which every planned stream failed is failed', () => {
    const run = begin()
    run.planned(['issue'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'streams.issue (org acme): HTTP 500')))

    expect(run.ended({ kind: 'finished' })).toMatchObject({
      status: 'failed',
      error: 'issue failed (org acme): HTTP 500',
    })
  })

  test('a skipped stream is named by its parent, which the error line already names when it was a stream of the run', () => {
    const run = begin()
    run.planned(['issue', 'comment'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'HTTP 404')))
    run.streamStarted('comment')
    run.streamEnded(
      ended(
        {
          ...failed('comment', 'streams.comment: couldn\'t read its parent stream "issue": HTTP 404'),
          status: 'skipped',
          parent: 'issue',
        },
        { parentError: 'HTTP 404' },
      ),
    )

    expect(run.ended({ kind: 'finished' })).toMatchObject({
      status: 'failed',
      error: 'issue failed: HTTP 404; comment skipped (its parent issue failed)',
    })
  })

  test("a skipped stream whose parent wasn't a stream of the run names the parent's error, since nothing else does", () => {
    const run = begin()
    run.planned(['comment', 'label'])
    run.streamStarted('comment')
    run.streamEnded(
      ended(
        {
          ...failed('comment', 'streams.comment: couldn\'t read its parent stream "issue": HTTP 404 from /x'),
          status: 'skipped',
          parent: 'issue',
        },
        { parentError: 'HTTP 404 from /x' },
      ),
    )
    run.streamStarted('label')
    run.streamEnded(ended(synced('label', 1)))

    expect(run.ended({ kind: 'finished' })).toMatchObject({
      status: 'partial',
      error: 'comment skipped (its parent issue failed: HTTP 404 from /x)',
    })
  })

  test('the failure kind is the first among the unsynced streams', () => {
    const run = begin()
    run.planned(['issue', 'comment', 'label'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'HTTP 404')))
    run.streamStarted('comment')
    run.streamEnded(ended({ ...failed('comment', 'streams.comment needs repair'), failure: 'repair' }))
    run.streamStarted('label')
    run.streamEnded(ended({ ...failed('label', "Tracker isn't signed in"), failure: 'sign_in' }))

    expect(run.ended({ kind: 'finished' })).toMatchObject({ status: 'failed', failure: 'repair' })
  })

  test('a run that failed outside any stream is failed with that error and its failure kind, its planned streams unread', () => {
    const run = begin()
    run.opened(OPENED)

    expect(
      run.ended({
        kind: 'failed',
        error: "Tracker isn't signed in: its session expired",
        failure: 'sign_in',
      }),
    ).toEqual({
      status: 'failed',
      error: "Tracker isn't signed in: its session expired",
      failure: 'sign_in',
      records: 0,
      errorRows: 0,
      warnings: [],
      notes: [],
      streams: [],
      changedTables: [],
      changeNotes: [],
      syncedWith: { connector: 'tracker', version: '2.0.0' },
      summary: "Tracker isn't signed in: its session expired",
      level: 'error',
    })
  })

  test('a run that ended before opening its connector records no connector and no change notes', () => {
    const record = begin().ended({ kind: 'failed', error: 'the connector would not start' })

    expect(record).toMatchObject({ status: 'failed', changeNotes: [] })
    expect(record).not.toHaveProperty('syncedWith')
    expect(record).not.toHaveProperty('movesSourceOnto')
  })

  test('a stopped run is stopped, with what it read before the stop, whatever its streams did', () => {
    const run = begin()
    run.planned(['issue', 'comment', 'label'])
    run.streamStarted('issue')
    run.streamEnded(ended(failed('issue', 'HTTP 404')))
    run.streamStarted('comment')
    run.streamEnded(ended(stopped('comment', 5)))

    expect(run.ended({ kind: 'stopped' })).toMatchObject({
      status: 'stopped',
      records: 5,
      streams: [failed('issue', 'HTTP 404'), stopped('comment', 5), unread('label')],
    })
    expect(run.ended({ kind: 'stopped' })).not.toHaveProperty('error')
  })

  describe('a run the service asked to stop', () => {
    function stoppedMidway() {
      const run = begin()
      run.planned(['issue', 'comment', 'label'])
      run.streamStarted('issue')
      run.streamEnded(ended(synced('issue', 2)))
      run.streamStarted('comment')
      run.streamEnded(ended(stopped('comment', 3)))
      return run
    }

    test('is recorded by why it was asked: the user or the agent', () => {
      expect(stoppedMidway().ended({ kind: 'stopped' }, 'stopped')).toMatchObject({
        status: 'stopped',
        summary: 'Stopped after 5 records read, no changes',
      })
    })

    test('is recorded by why it was asked: the stall watchdog, whose summary says how long nothing moved, by default 10 min', () => {
      expect(stoppedMidway().ended({ kind: 'stopped' }, 'stalled')).toMatchObject({
        status: 'stalled',
        summary: 'Stalled: no progress for 10 min. Stopped after 5 records read, no changes',
      })
    })

    test('is recorded by why it was asked: the engine closing', () => {
      expect(stoppedMidway().ended({ kind: 'stopped' }, 'interrupted')).toMatchObject({
        status: 'interrupted',
        summary: 'Interrupted after 5 records read, no changes',
      })
    })

    test('that ends stopped without having been asked is recorded as stopped by the user', () => {
      expect(stoppedMidway().ended({ kind: 'stopped' })).toMatchObject({ status: 'stopped' })
    })

    test('but finished regardless is recorded as it finished', () => {
      const run = begin()
      run.planned(['issue'])
      run.streamStarted('issue')
      run.streamEnded(ended(synced('issue', 2)))

      expect(run.ended({ kind: 'finished' }, 'stalled')).toMatchObject({ status: 'succeeded' })
    })
  })

  describe('the run notes', () => {
    const distinct = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`)
    const first50 = distinct.slice(0, 50)

    test('keep the first 50 distinct lines the connector logged, since a line repeats on every page or retry, and count the rest', () => {
      const run = begin()
      for (const line of [...first50, 'line 1', ...distinct.slice(50), 'line 60']) run.note(line)

      expect(run.notes()).toEqual([...first50, '… and 11 more lines in the engine log'])
      expect(run.ended({ kind: 'finished' })).toMatchObject({
        notes: [...first50, '… and 11 more lines in the engine log'],
      })
    })

    test('are the distinct lines so far while the run goes on', () => {
      const run = begin()
      run.note('line 1')
      run.note('line 1')
      run.note('line 2')

      expect(run.notes()).toEqual(['line 1', 'line 2'])
    })
  })

  describe('the summary line and the log level', () => {
    test('of a succeeded run say what it read and changed, the bad rows only when there were any', () => {
      const run = begin()
      run.planned(['issue'])
      run.streamStarted('issue')
      run.streamEnded(ended(synced('issue', 1200)))
      run.tableChanged('tracker.issue')
      run.tableChanged('tracker.issue_labels')

      expect(run.ended({ kind: 'finished' })).toMatchObject({
        changedTables: ['tracker.issue', 'tracker.issue_labels'],
        summary: '1,200 records read, 2 table(s) changed',
        level: 'info',
      })
    })

    test('of a partial run name what failed, then what the others read and changed', () => {
      const run = begin()
      run.planned(['issue', 'comment'])
      run.streamStarted('issue')
      run.streamEnded(ended(failed('issue', 'HTTP 404')))
      run.streamStarted('comment')
      run.streamEnded(ended(synced('comment', 3)))
      run.tableChanged('tracker.comment')

      expect(run.ended({ kind: 'finished' })).toMatchObject({
        summary: 'issue failed: HTTP 404; the others synced, 3 records read, 1 table(s) changed',
        level: 'warn',
      })
    })

    test('of a failed run are its error, as an error', () => {
      const run = begin()
      run.planned(['issue'])
      run.streamStarted('issue')
      run.streamEnded(ended(failed('issue', 'HTTP 500')))

      expect(run.ended({ kind: 'finished' })).toMatchObject({
        summary: 'issue failed: HTTP 500',
        level: 'error',
      })
    })

    test('of a stalled run warn; of a stopped or interrupted one are news', () => {
      const level = (reason: 'stalled' | 'stopped' | 'interrupted') =>
        begin().ended({ kind: 'stopped' }, reason).level
      expect(level('stalled')).toBe('warn')
      expect(level('stopped')).toBe('info')
      expect(level('interrupted')).toBe('info')
    })
  })

  describe('the streams being read', () => {
    test('are the ones started and not ended, and none before the plan or between streams', () => {
      const run = begin()
      expect(run.readingStreams()).toEqual([])
      run.planned(['issue', 'comment'])
      expect(run.readingStreams()).toEqual([])
      run.streamStarted('issue')
      expect(run.readingStreams()).toEqual(['issue'])
      run.streamEnded(ended(synced('issue', 2)))
      expect(run.readingStreams()).toEqual([])
    })
  })

  describe('the nothing-read warning', () => {
    const askedNothing = (stream: string): StreamStats => ({ ...synced(stream, 0), pages: 0 })

    test('is added to a succeeded run whose streams all read no page', () => {
      const run = begin()
      run.planned(['issue', 'comment'])
      run.streamStarted('issue')
      run.streamEnded(ended(askedNothing('issue')))
      run.streamStarted('comment')
      run.streamEnded(ended(askedNothing('comment'), { warnings: ['comment: left as it was'] }))

      expect(run.ended({ kind: 'finished' })).toMatchObject({
        status: 'succeeded',
        warnings: ['comment: left as it was', NOTHING_READ],
      })
    })

    test('is not added when a stream read a page, even one with no records', () => {
      const run = begin()
      run.planned(['issue', 'comment'])
      run.streamStarted('issue')
      run.streamEnded(ended(askedNothing('issue')))
      run.streamStarted('comment')
      run.streamEnded(ended(synced('comment', 0)))

      expect(run.ended({ kind: 'finished' })).toMatchObject({ status: 'succeeded', warnings: [] })
    })

    test('is not added to a run that is not succeeded, nor to one with no streams', () => {
      const partial = begin()
      partial.planned(['issue', 'comment'])
      partial.streamStarted('issue')
      partial.streamEnded(ended(askedNothing('issue')))
      partial.streamStarted('comment')
      partial.streamEnded(ended({ ...failed('comment', 'HTTP 404'), pages: 0 }))
      expect(partial.ended({ kind: 'finished' })).toMatchObject({ status: 'partial', warnings: [] })

      const empty = begin()
      empty.planned([])
      expect(empty.ended({ kind: 'finished' })).toMatchObject({ status: 'succeeded', warnings: [] })
    })
  })

  test('carries trace on the finished run record when provided', () => {
    const run = begin()
    run.planned(['issue'])
    run.streamStarted('issue')
    run.streamEnded(ended(synced('issue', 1)))
    const trace = {
      startedAt: '2026-12-01T10:00:00Z',
      seconds: 1,
      streams: [],
      entries: [],
      omitted: 0,
      throughput: [],
    }
    expect(run.ended({ kind: 'finished', trace }).trace).toBe(trace)
  })
})
