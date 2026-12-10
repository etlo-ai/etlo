import { describe, expect, test } from 'bun:test'
import { afterOutcome, newStreamRecord, type StreamRecord } from '../db/meta/index.ts'
import type { FailureKind, SourceDef, StreamStats } from '../shared/types.ts'
import { sourceStreams, tableStream } from './stream-health.ts'

const github: SourceDef = { id: 'github', name: 'GitHub', connector: 'github', config: {} }

const stats = (stream: string, fields: Partial<StreamStats> = {}): StreamStats => ({
  stream,
  status: 'succeeded',
  records: 0,
  pages: 0,
  seconds: 0,
  ...fields,
})

const day = (n: number) => new Date(Date.UTC(2026, 10, 6 + n, 10)).toISOString()

const after = (stream: string, ...outcomes: Partial<StreamStats>[]) =>
  outcomes.reduce(
    (record, fields, run) => afterOutcome(record, stats(stream, fields), day(run)),
    newStreamRecord('github', stream),
  )

const SYNCED: Partial<StreamStats> = {}

const failed = (error = 'HTTP 404', failure?: FailureKind): Partial<StreamStats> => ({
  status: 'failed',
  error,
  ...(failure ? { failure } : {}),
})

const skipped = (parent: string): Partial<StreamStats> => ({ status: 'skipped', parent })

const heldOutByFailures = (stream: string) => after(stream, SYNCED, failed(), failed(), failed())

const heldOutByRepair = (stream: string, error: string) => after(stream, SYNCED, failed(error, 'repair'))

const healths = (source: SourceDef, records: StreamRecord[], run: StreamStats[]) =>
  sourceStreams(source, records, run, { editable: false }).map(({ fixable: _, ...health }) => health)

describe("a stream's health", () => {
  test('is new, fresh, behind or needs you, from its record', () => {
    const run = [
      stats('issue'),
      stats('release'),
      stats('commit'),
      stats('pull'),
      stats('tag', { status: 'unread' }),
    ]
    const records = [
      after('issue', SYNCED),
      after('release', SYNCED, failed(), failed()),
      heldOutByRepair('commit', 'no rows where it had some'),
      after('pull', SYNCED, failed()),
    ]

    expect(healths(github, records, run)).toEqual([
      { stream: 'issue', health: 'fresh' },
      { stream: 'release', health: 'behind', error: 'HTTP 404' },
      { stream: 'commit', health: 'needs_you', error: 'no rows where it had some', failure: 'repair' },
      { stream: 'pull', health: 'behind', error: 'HTTP 404' },
      { stream: 'tag', health: 'new' },
    ])
  })

  test('turned off wins over held out, and lists a stream with neither a record nor a run', () => {
    const source = { ...github, streams: { label: { enabled: false }, milestone: { enabled: false } } }
    const records = [after('issue', SYNCED), heldOutByFailures('milestone')]
    expect(healths(source, records, [stats('issue')])).toEqual([
      { stream: 'issue', health: 'fresh' },
      { stream: 'milestone', health: 'off' },
      { stream: 'label', health: 'off' },
    ])
  })

  test('two streams skipped under each other are behind, and working them out ends', () => {
    const records = [
      after('comment', SYNCED, skipped('reaction')),
      after('reaction', SYNCED, skipped('comment')),
    ]
    expect(healths(github, records, [])).toEqual([
      { stream: 'comment', health: 'behind' },
      { stream: 'reaction', health: 'behind' },
    ])
  })

  test("of a skipped stream is its parent's when the parent needs you, and behind otherwise", () => {
    const skipError = (stream: string, parent: string) =>
      `streams.${stream}: couldn't read its parent stream "${parent}": HTTP 404`
    const runSkipped = (stream: string, parent: string) =>
      stats(stream, { status: 'skipped', error: skipError(stream, parent), parent })
    const run = [
      stats('issue', { status: 'failed' }),
      runSkipped('comment', 'issue'),
      runSkipped('reaction', 'comment'),
      stats('pull', { status: 'failed' }),
      runSkipped('review', 'pull'),
    ]
    const records = [
      heldOutByFailures('issue'),
      after('comment', SYNCED, skipped('issue')),
      after('reaction', SYNCED, skipped('comment')),
      after('pull', SYNCED, failed(), failed()),
      after('review', SYNCED, skipped('pull')),
    ]

    expect(healths(github, records, run)).toEqual([
      { stream: 'issue', health: 'needs_you', error: 'HTTP 404' },
      { stream: 'comment', health: 'needs_you', error: skipError('comment', 'issue') },
      { stream: 'reaction', health: 'needs_you', error: skipError('reaction', 'comment') },
      { stream: 'pull', health: 'behind', error: 'HTTP 404' },
      { stream: 'review', health: 'behind', error: skipError('review', 'pull') },
    ])
  })

  test("of a stream left out under a held-out parent still needs you, though the last run never reached it, for its parent's error", () => {
    const records = [
      heldOutByFailures('issue'),
      after('comment', SYNCED, skipped('issue')),
      after('reaction', SYNCED, skipped('comment')),
    ]
    expect(healths(github, records, [stats('pull', { status: 'succeeded' })])).toEqual([
      { stream: 'pull', health: 'new' },
      { stream: 'issue', health: 'needs_you', error: 'HTTP 404' },
      {
        stream: 'comment',
        health: 'needs_you',
        error: 'streams.comment: couldn\'t read its parent stream "issue": HTTP 404',
      },
      {
        stream: 'reaction',
        health: 'needs_you',
        error:
          'streams.reaction: couldn\'t read its parent stream "comment": streams.comment: couldn\'t read its parent stream "issue": HTTP 404',
      },
    ])
  })

  const listed = [
    after('a', SYNCED),
    after('b', SYNCED, failed(), failed()),
    after('c', SYNCED),
    heldOutByFailures('d'),
  ]
  const names = (run: StreamStats[]) => healths(github, listed, run).map((s) => s.stream)

  test("lists the last run's streams in its order, then those it left out; not one only a record names", () => {
    expect(names([stats('c'), stats('a')])).toEqual(['c', 'a', 'd'])
  })

  test('a run that ended before reading any stream lists the streams its records name', () => {
    expect(names([])).toEqual(['a', 'b', 'c', 'd'])
  })
})

describe('Fix with agent', () => {
  const run = [
    stats('invoice', { status: 'failed', failure: 'repair' }),
    stats('payment', { status: 'failed' }),
    stats('refund', { status: 'skipped', error: 'its parent payment failed', parent: 'payment' }),
    stats('account', { status: 'failed', failure: 'sign_in' }),
    stats('customer'),
  ]
  const records = [
    heldOutByRepair('invoice', 'needs repair: no rows'),
    after('payment', SYNCED, failed('HTTP 500'), failed('HTTP 500')),
    after('refund', SYNCED, skipped('payment')),
    after('account', SYNCED, failed('Sign in again', 'sign_in')),
    after('customer', SYNCED),
    heldOutByFailures('charge'),
    heldOutByRepair('page', 'needs repair: no rows'),
  ]
  const offered = (editable: boolean) =>
    sourceStreams(github, records, run, { editable })
      .filter((stream) => stream.fixable)
      .map((stream) => stream.stream)

  test("is offered for each failing stream of a connector the agent can change, but not a sign-in's or a skip's", () => {
    expect(offered(true)).toEqual(['invoice', 'payment', 'charge', 'page'])
  })

  test("of a connector the agent can't change is offered only for a stream that needs repair", () => {
    expect(offered(false)).toEqual(['invoice', 'page'])
  })

  test('is offered for a stream still failing after a run that read it no more, stopped or succeeded', () => {
    const stopped = [stats('customer'), stats('payment', { status: 'stopped' })]
    const payment = sourceStreams(github, records, stopped, { editable: true }).find(
      (s) => s.stream === 'payment',
    )
    expect(payment).toMatchObject({ health: 'behind', fixable: true })
  })
})

describe("a table's stream", () => {
  const streams = ['note', 'note_tag', 'deal']

  test('is the stream of its own table, its current view or a child table, the longest name first', () => {
    expect(tableStream('demo', streams, 'demo.note')).toBe('note')
    expect(tableStream('demo', streams, 'demo.deal__current')).toBe('deal')
    expect(tableStream('demo', streams, 'demo.note_authors')).toBe('note')
    expect(tableStream('demo', streams, 'demo.note_tag_colors')).toBe('note_tag')
  })

  test('is null for a table no stream owns', () => {
    expect(tableStream('demo', streams, 'demo.person')).toBeNull()
  })
})
