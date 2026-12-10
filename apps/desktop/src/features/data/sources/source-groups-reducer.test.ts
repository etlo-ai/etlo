import { expect, test } from 'bun:test'
import {
  groupSources,
  sourceGroupsReducer,
  attentionAtStart,
} from '~/features/data/sources/source-groups-reducer'
import type { SourceState } from '~/features/data/sources/source-state'

const source = (id: string, state: SourceState) => ({ id, state })
const synced = (warned: boolean): SourceState => ({ kind: 'synced', at: null, warned })

test('sources whose status asks something of the user need attention; the rest keep their order', () => {
  const sources = [
    source('ok', synced(false)),
    source('failed', { kind: 'failed' }),
    source('never', { kind: 'never_synced' }),
    source('partial', { kind: 'partial' }),
    source('needs-you', { kind: 'needs_you', tables: 2 }),
    source('stalled', { kind: 'stalled' }),
    source('paused', { kind: 'paused' }),
    source('sign-in', { kind: 'sign_in' }),
    source('warned', synced(true)),
    source('stopped', { kind: 'stopped' }),
    source('interrupted', { kind: 'interrupted' }),
    source('desktop', { kind: 'needs_desktop_app' }),
  ]
  const { attention, healthy } = groupSources(sources, new Set())
  expect(attention.map((s) => s.id)).toEqual([
    'failed',
    'partial',
    'needs-you',
    'stalled',
    'paused',
    'sign-in',
    'warned',
  ])
  expect(healthy.map((s) => s.id)).toEqual(['ok', 'never', 'stopped', 'interrupted', 'desktop'])
})

test('a syncing source keeps the group it was in, so Sync on a failed source leaves it in place', () => {
  const syncing = [source('was-failed', { kind: 'syncing' }), source('was-ok', { kind: 'syncing' })]
  const { attention, healthy } = groupSources(syncing, new Set(['was-failed']))
  expect(attention.map((s) => s.id)).toEqual(['was-failed'])
  expect(healthy.map((s) => s.id)).toEqual(['was-ok'])
})

const shown = (sources: ReturnType<typeof source>[]) => ({ type: 'sources-shown' as const, sources })
const ids = (grouped: { id: string }[]) => grouped.map((s) => s.id)

test('a failed source that starts syncing stays among those needing attention, poll after poll', () => {
  const syncing = [source('a', { kind: 'syncing' }), source('b', synced(false))]
  const stillSyncing = [source('a', { kind: 'syncing' }), source('b', { kind: 'syncing' })]
  const before = [shown(syncing), shown(stillSyncing)].reduce(
    sourceGroupsReducer,
    attentionAtStart([source('a', { kind: 'failed' }), source('b', synced(false))]),
  )
  expect(ids(groupSources(stillSyncing, before).attention)).toEqual(['a'])
  expect(ids(groupSources(stillSyncing, before).healthy)).toEqual(['b'])
})

test('a source moves once its sync ends well, and stays put when it syncs again', () => {
  const syncing = [source('a', { kind: 'syncing' })]
  const before = [shown(syncing), shown([source('a', synced(false))])].reduce(
    sourceGroupsReducer,
    attentionAtStart([source('a', { kind: 'failed' })]),
  )
  expect(ids(groupSources(syncing, before).healthy)).toEqual(['a'])
})

test('new sources are grouped right in the render that shows them, before the reducer has heard of them', () => {
  const before = attentionAtStart([source('a', { kind: 'failed' })])
  expect(ids(groupSources([source('a', { kind: 'syncing' })], before).attention)).toEqual(['a'])
})

test('sources are grouped the same before the reducer hears of them as after', () => {
  const before = attentionAtStart([source('a', { kind: 'failed' }), source('b', synced(false))])
  const next = [
    source('a', { kind: 'syncing' }),
    source('b', { kind: 'syncing' }),
    source('c', { kind: 'failed' }),
  ]
  const heard = sourceGroupsReducer(before, shown(next))
  expect(ids(groupSources(next, before).attention)).toEqual(ids(groupSources(next, heard).attention))
  expect(ids(groupSources(next, before).healthy)).toEqual(ids(groupSources(next, heard).healthy))
})

test('sources that leave the groups as they were change nothing, so they render nothing again', () => {
  const sources = [source('a', { kind: 'failed' }), source('b', synced(false))]
  const before = attentionAtStart(sources)
  expect(sourceGroupsReducer(before, shown([...sources]))).toBe(before)
})
