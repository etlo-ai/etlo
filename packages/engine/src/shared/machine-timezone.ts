import { UTC, currentNamedRegion, type Timezone } from '@etlo/calendar'

export type MachineTimezone = () => string

export const systemTimezone: MachineTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

export function projectTimezoneFor(machine: MachineTimezone): Timezone {
  try {
    return currentNamedRegion(machine()) ?? UTC
  } catch {
    return UTC
  }
}
