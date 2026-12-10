import { expect, test } from 'bun:test'
import { UTC, parseTimezone, type Timezone } from '@etlo/calendar'
import type { ProjectTimezone } from '~/lib/engine'
import {
  createTimezoneSearch,
  displayedTimezone,
  namesTimezone,
  regionLabel,
  regionLabelled,
  regionsMatching,
  timezoneQuery,
} from './project-timezone'

const zone = (name: string) => parseTimezone(name)!
const REGIONS: Timezone[] = [
  UTC,
  zone('America/Los_Angeles'),
  zone('America/New_York'),
  zone('Asia/Kolkata'),
  zone('Europe/Berlin'),
]

test('an empty search lists every region', () => {
  expect(regionsMatching(REGIONS, '  ')).toEqual(REGIONS)
})

test('a search matches a region by any part of its name as it reads, ignoring case', () => {
  expect(regionsMatching(REGIONS, 'berlin')).toEqual([zone('Europe/Berlin')])
  expect(regionsMatching(REGIONS, 'New York')).toEqual([zone('America/New_York')])
  expect(regionsMatching(REGIONS, 'new_york')).toEqual([zone('America/New_York')])
  expect(regionsMatching(REGIONS, 'america')).toEqual([zone('America/Los_Angeles'), zone('America/New_York')])
  expect(regionsMatching(REGIONS, 'utc')).toEqual([UTC])
  expect(regionsMatching(REGIONS, 'mars')).toEqual([])
})

test('a region reads as its place, with spaces', () => {
  expect(regionLabel(zone('America/New_York'))).toBe('America/New York')
  expect(regionLabel(UTC)).toBe('UTC')
})

test('a picked label is the region it reads as, and a label no region reads as is none', () => {
  expect(regionLabelled(REGIONS, 'America/New York')).toBe(zone('America/New_York'))
  expect(regionLabelled(REGIONS, 'UTC')).toBe(UTC)
  expect(regionLabelled(REGIONS, 'America/New')).toBeNull()
})

test('a project file with a problem names no timezone, not even UTC, the one it falls back to', () => {
  const problem: ProjectTimezone = {
    kind: 'problem',
    timezone: UTC,
    problem: 'project.json names "Mars/Olympus"',
  }
  expect(namesTimezone(problem, UTC)).toBe(false)
  expect(namesTimezone({ kind: 'named', timezone: UTC }, UTC)).toBe(true)
  expect(namesTimezone({ kind: 'named', timezone: zone('Europe/Berlin') }, UTC)).toBe(false)
})

test('a project file holding a region under its old name names the region as it is called today', () => {
  const calcutta: ProjectTimezone = { kind: 'named', timezone: 'Asia/Calcutta' as Timezone }
  expect(namesTimezone(calcutta, 'Asia/Kolkata' as Timezone)).toBe(true)
  expect(namesTimezone(calcutta, zone('Europe/Berlin'))).toBe(false)
})

test('a project file holding a fixed offset names no region', () => {
  const fixed: ProjectTimezone = { kind: 'named', timezone: 'Etc/GMT+5' as Timezone }
  expect(namesTimezone(fixed, UTC)).toBe(false)
})

test('timezone search shows the current region when idle and keeps the filter query during exit until finishClose', () => {
  const current: ProjectTimezone = { kind: 'named', timezone: zone('America/New_York') }
  const search = createTimezoneSearch(REGIONS)

  expect(displayedTimezone(search.getSnapshot(), current)).toBe('America/New York')
  expect(timezoneQuery(search.getSnapshot())).toBe('')

  search.type('ber')
  expect(displayedTimezone(search.getSnapshot(), current)).toBe('ber')
  expect(timezoneQuery(search.getSnapshot())).toBe('ber')

  search.clear()
  expect(displayedTimezone(search.getSnapshot(), current)).toBe('America/New York')
  expect(timezoneQuery(search.getSnapshot())).toBe('ber')

  search.finishClose()
  expect(displayedTimezone(search.getSnapshot(), current)).toBe('America/New York')
  expect(timezoneQuery(search.getSnapshot())).toBe('')
})

test('picking a different region holds the popup filter during exit, resets on finishClose, and reports the picked timezone', () => {
  const current: ProjectTimezone = { kind: 'named', timezone: zone('America/New_York') }
  const search = createTimezoneSearch(REGIONS)
  const selected: Timezone[] = []

  search.type('ber')
  search.pick('Europe/Berlin', current, (tz) => void selected.push(tz))

  expect(search.getSnapshot()).toEqual({ kind: 'closing', query: 'ber' })
  expect(selected).toEqual([zone('Europe/Berlin')])

  search.finishClose()
  expect(search.getSnapshot()).toEqual({ kind: 'idle' })
})

test('picking the current region or an unknown label holds closing query until finishClose without reporting a change', () => {
  const current: ProjectTimezone = { kind: 'named', timezone: zone('America/New_York') }
  const search = createTimezoneSearch(REGIONS)
  const selected: Timezone[] = []

  search.type('new')
  search.pick('America/New York', current, (tz) => void selected.push(tz))
  expect(search.getSnapshot()).toEqual({ kind: 'closing', query: 'new' })
  search.finishClose()
  expect(search.getSnapshot()).toEqual({ kind: 'idle' })
  expect(selected).toEqual([])

  search.type('mars')
  search.pick('Mars/Olympus', current, (tz) => void selected.push(tz))
  expect(search.getSnapshot()).toEqual({ kind: 'closing', query: 'mars' })
  search.finishClose()
  expect(search.getSnapshot()).toEqual({ kind: 'idle' })
  expect(selected).toEqual([])
})
