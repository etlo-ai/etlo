import { describe, expect, test } from 'bun:test'
import { sourceStateOf, type SourceFacts } from './source-state.ts'

const synced: SourceFacts = {
  syncing: false,
  needsDesktopApp: false,
  schedulePaused: false,
  signInNeeded: false,
  lastRun: { status: 'succeeded' },
  syncedAt: '2026-11-07T10:00:00.000Z',
  streamHealth: [
    { stream: 'issue', health: 'fresh' },
    { stream: 'pull', health: 'fresh' },
  ],
  tables: [{ stream: 'issue' }, { stream: 'issue' }, { stream: 'pull' }],
}

describe("a source's status", () => {
  test('is the first that applies, from syncing down to synced', () => {
    const needsYou = [
      { stream: 'issue', health: 'needs_you' as const },
      { stream: 'pull', health: 'behind' as const },
    ]
    const partly = [
      { stream: 'issue', health: 'fresh' as const },
      { stream: 'pull', health: 'behind' as const },
    ]
    const cases: [Partial<SourceFacts>, ReturnType<typeof sourceStateOf>][] = [
      [{ syncing: true, needsDesktopApp: true }, { kind: 'syncing' }],
      [{ needsDesktopApp: true, schedulePaused: true }, { kind: 'needs_desktop_app' }],
      [{ schedulePaused: true, signInNeeded: true }, { kind: 'paused' }],
      [{ signInNeeded: true, lastRun: null }, { kind: 'sign_in' }],
      [{ lastRun: null, streamHealth: needsYou }, { kind: 'never_synced' }],
      [{ lastRun: { status: 'stalled' }, streamHealth: needsYou }, { kind: 'stalled' }],
      [{ streamHealth: needsYou }, { kind: 'needs_you', tables: 2 }],
      [{ streamHealth: partly, lastRun: { status: 'partial' } }, { kind: 'partial' }],
      [{}, { kind: 'synced', at: '2026-11-07T10:00:00.000Z', warned: false }],
    ]
    for (const [facts, expected] of cases) expect(sourceStateOf({ ...synced, ...facts })).toEqual(expected)
  })

  test('says the last sync stopped, stalled or was interrupted, apart from partly synced', () => {
    for (const status of ['stopped', 'stalled', 'interrupted'] as const) {
      const behind = [{ stream: 'issue', health: 'behind' as const }]
      expect(sourceStateOf({ ...synced, lastRun: { status }, streamHealth: behind })).toEqual({
        kind: status,
      })
    }
  })

  test('counts a stream that needs you and has no table yet as one table', () => {
    const streamHealth = [
      { stream: 'issue', health: 'needs_you' as const },
      { stream: 'label', health: 'needs_you' as const },
    ]
    expect(sourceStateOf({ ...synced, streamHealth })).toEqual({ kind: 'needs_you', tables: 3 })
  })

  test('is sync failed when every stream it reads is behind, or the last sync failed before any', () => {
    const streamHealth = [
      { stream: 'issue', health: 'behind' as const },
      { stream: 'pull', health: 'behind' as const },
      { stream: 'label', health: 'off' as const },
    ]
    expect(sourceStateOf({ ...synced, streamHealth, lastRun: { status: 'failed' } })).toEqual({
      kind: 'failed',
    })
    expect(sourceStateOf({ ...synced, lastRun: { status: 'failed' } })).toEqual({ kind: 'failed' })
  })

  test('is synced with a warning when the last sync left a table as it was', () => {
    const lastRun = { status: 'succeeded' as const, warnings: ['Nothing was read'] }
    expect(sourceStateOf({ ...synced, lastRun })).toEqual({
      kind: 'synced',
      at: '2026-11-07T10:00:00.000Z',
      warned: true,
    })
  })
})
