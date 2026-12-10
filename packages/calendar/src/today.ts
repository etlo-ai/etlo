import { addDays, utcMsOf, type Day } from './day'
import { localDayAt, offsetMinutesAt, UTC, type Timezone } from './timezone'

export interface Today {
  day: Day
  endsAt: Date
}

const MAX_OFFSET_MS = 15 * 3_600_000
const MINUTE_MS = 60_000

function firstMomentOf(day: Day, timezone: Timezone): number {
  const midnightUtc = utcMsOf(day)
  if (timezone === UTC) return midnightUtc
  const guess = midnightUtc - offsetMinutesAt(new Date(midnightUtc), timezone) * MINUTE_MS
  if (localDayAt(guess, timezone) === day && localDayAt(guess - 1, timezone) < day) return guess
  let before = midnightUtc - MAX_OFFSET_MS
  let onOrAfter = midnightUtc + MAX_OFFSET_MS
  while (onOrAfter - before > 1) {
    const middle = Math.floor((before + onOrAfter) / 2)
    if (localDayAt(middle, timezone) >= day) onOrAfter = middle
    else before = middle
  }
  return onOrAfter
}

export function todayAt(moment: Date, timezone: Timezone): Today {
  const day = localDayAt(moment.getTime(), timezone)
  return { day, endsAt: new Date(firstMomentOf(addDays(day, 1), timezone)) }
}
