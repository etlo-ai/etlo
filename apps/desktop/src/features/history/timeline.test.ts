import { expect, test } from 'bun:test'
import type { HistoryEntry } from '~/lib/engine'
import { countByKind, filterEntries, groupByDay, kindsOf } from './timeline'

type File = HistoryEntry['files'][number]

const file = (path: string, kind: File['kind'], change: File['change'] = 'modified'): File => ({
  path,
  kind,
  name: kind === 'project' ? null : path.slice(path.indexOf('/') + 1),
  change,
})

const entry = (id: string, at: Date, files: File[]): HistoryEntry => ({
  id,
  title: id,
  at: at.toISOString(),
  author: 'Ada',
  turnId: null,
  undoneBy: null,
  undoes: null,
  files,
})

const now = new Date(2026, 9, 28, 15, 0).getTime()
const hoursAgo = (hours: number) => new Date(now - hours * 3_600_000)

test('an entry shows each kind it touched once, and the project only when nothing else changed', () => {
  const turn = entry('turn', hoursAgo(1), [
    file('models/won.sql', 'model', 'added'),
    file('dashboards/sales.json', 'dashboard'),
    file('dashboards/owners.json', 'dashboard', 'added'),
  ])
  const initial = entry('initial', hoursAgo(2), [
    file('.gitignore', 'project', 'added'),
    file('sources/demo.json', 'source', 'added'),
  ])
  const rules = entry('rules', hoursAgo(3), [file('.gitignore', 'project')])

  expect(kindsOf(turn)).toEqual(['dashboard', 'model'])
  expect(kindsOf(initial)).toEqual(['source'])
  expect(kindsOf(rules)).toEqual(['project'])
  expect(countByKind([turn, initial, rules])).toEqual({
    all: 3,
    dashboard: 1,
    model: 1,
    source: 1,
    connector: 0,
  })
  expect(filterEntries([turn, initial, rules], 'dashboard').map((e) => e.id)).toEqual(['turn'])
})

test('entries fall under Today, Yesterday, then dated days, keeping their order', () => {
  const entries = [
    entry('a', hoursAgo(1), []),
    entry('b', hoursAgo(5), []),
    entry('c', hoursAgo(20), []),
    entry('d', new Date(2026, 9, 20, 9), []),
    entry('e', new Date(2025, 11, 31, 9), []),
  ]

  const days = groupByDay(entries, now)

  expect(days.map((day) => [day.label, day.entries.map((e) => e.id)])).toEqual([
    ['Today', ['a', 'b']],
    ['Yesterday', ['c']],
    ['Tue, Oct 20', ['d']],
    ['Wed, Dec 31, 2025', ['e']],
  ])
})
