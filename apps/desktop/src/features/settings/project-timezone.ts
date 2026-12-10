import { currentNamedRegion, type Timezone } from '@etlo/calendar'
import type { ProjectTimezone } from '~/lib/engine'
import { createStore } from '~/lib/store'

export type TimezoneSearch =
  | { kind: 'idle' }
  | { kind: 'searching'; query: string }
  | { kind: 'closing'; query: string }

const IDLE: TimezoneSearch = { kind: 'idle' }

export const regionLabel = (timezone: Timezone) => timezone.replaceAll('_', ' ')

const searchable = (text: string) => text.trim().toLowerCase().replaceAll('_', ' ')

export function regionsMatching(regions: Timezone[], query: string) {
  const wanted = searchable(query)
  if (wanted === '') return regions
  return regions.filter((timezone) => searchable(timezone).includes(wanted))
}

export const regionLabelled = (regions: Timezone[], label: string) =>
  regions.find((timezone) => regionLabel(timezone) === label) ?? null

export const namesTimezone = (current: ProjectTimezone, timezone: Timezone) =>
  current.kind === 'named' && (currentNamedRegion(current.timezone) ?? current.timezone) === timezone

export const displayedTimezone = (search: TimezoneSearch, current: ProjectTimezone) =>
  search.kind === 'searching' ? search.query : regionLabel(current.timezone)

export const timezoneQuery = (search: TimezoneSearch) => (search.kind === 'idle' ? '' : search.query)

export function createTimezoneSearch(regions: Timezone[]) {
  const holdForClose = (current: TimezoneSearch): TimezoneSearch =>
    current.kind === 'searching' ? { kind: 'closing', query: current.query } : current

  return createStore<
    TimezoneSearch,
    {
      type: (query: string) => void
      clear: () => void
      finishClose: () => void
      pick: (label: string, current: ProjectTimezone, onSelect: (timezone: Timezone) => void) => void
    }
  >(IDLE, (read, publish) => ({
    type: (query) => {
      const current = read()
      if (current.kind === 'searching' && current.query === query) return
      publish({ kind: 'searching', query })
    },
    clear: () => publish(holdForClose(read())),
    finishClose: () => {
      if (read().kind === 'closing') publish(IDLE)
    },
    pick: (label, current, onSelect) => {
      publish(holdForClose(read()))
      const picked = regionLabelled(regions, label)
      if (picked !== null && !namesTimezone(current, picked)) onSelect(picked)
    },
  }))
}
