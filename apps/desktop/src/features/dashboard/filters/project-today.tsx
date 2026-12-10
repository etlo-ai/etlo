import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react'
import { UTC, offsetMinutesAt, parseTimezone, todayAt, type Day, type Timezone } from '@etlo/calendar'
import { scheduleTimeout } from '~/lib/browser'

const MARGIN_PAST_MIDNIGHT_MS = 1_000

export const projectToday = (timezone: Timezone): Day => todayAt(new Date(), timezone).day

export function hearProjectMidnight(timezone: Timezone, listener: () => void) {
  let cancel = () => {}
  const wait = () => {
    cancel = scheduleTimeout(
      () => {
        listener()
        wait()
      },
      todayAt(new Date(), timezone).endsAt.getTime() + MARGIN_PAST_MIDNIGHT_MS - Date.now(),
    )
  }
  wait()
  return () => cancel()
}

export function daysNote(moment: Date, project: Timezone, viewer: Timezone): string | null {
  if (offsetMinutesAt(moment, project) === offsetMinutesAt(moment, viewer)) return null
  return `Days start at midnight in ${placeOf(project)}, the project's timezone, not yours`
}

const placeOf = (timezone: Timezone) => (timezone.split('/').at(-1) ?? timezone).replaceAll('_', ' ')

const viewerTimezone = (): Timezone => parseTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone) ?? UTC

const ProjectTimezone = createContext<Timezone | null>(null)

export function ProjectTimezoneProvider({ timezone, children }: { timezone: Timezone; children: ReactNode }) {
  return <ProjectTimezone value={timezone}>{children}</ProjectTimezone>
}

function useProjectTimezone(hook: string) {
  const timezone = useContext(ProjectTimezone)
  if (timezone === null) {
    throw new Error(
      `${hook} reads the project timezone of a dashboard; render it inside ProjectTimezoneProvider`,
    )
  }
  return timezone
}

function useReadAtProjectMidnight<T>(hook: string, read: (timezone: Timezone) => T) {
  const timezone = useProjectTimezone(hook)
  return useSyncExternalStore(
    (listener) => hearProjectMidnight(timezone, listener),
    () => read(timezone),
  )
}

export const useProjectToday = () => useReadAtProjectMidnight('useProjectToday', projectToday)

export const useDaysNote = () =>
  useReadAtProjectMidnight('useDaysNote', (timezone) => daysNote(new Date(), timezone, viewerTimezone()))
