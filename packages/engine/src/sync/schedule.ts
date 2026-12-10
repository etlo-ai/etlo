import type { SourceDef } from '../shared/types.ts'

export const SCHEDULER_TICK_MS = 30_000

export interface ScheduleState {
  schedule: SourceDef['schedule']
  lastStartedAt: string | undefined
  paused: boolean
}

export function nextSyncDue({ schedule, lastStartedAt, paused }: ScheduleState) {
  if (!schedule || paused) return undefined
  if (!lastStartedAt) return 0
  return Date.parse(lastStartedAt) + schedule.everyMinutes * 60_000
}
