import { MONDAY, todayAt, type Day, type Timezone, type Weekday } from '@etlo/calendar'

export type Clock = () => Date

export const systemClock: Clock = () => new Date()

export interface RunMoment {
  now: Date
  timezone: Timezone
  today: Day
  weekStart: Weekday
}

export type RunClock = () => RunMoment

export const runMomentAt = (now: Date, timezone: Timezone, weekStart: Weekday = MONDAY): RunMoment => ({
  now,
  timezone,
  today: todayAt(now, timezone).day,
  weekStart,
})
