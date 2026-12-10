import { weekdayOfWeekStart, type WeekStart, type Weekday } from '@etlo/calendar'
import type { LocalTimeDefinition } from '../db/local-time.ts'
import type { Warehouse } from '../db/warehouse.ts'
import { runMomentAt, type Clock, type RunClock } from '../shared/clock.ts'
import {
  DEFAULT_PROJECT_SETTINGS,
  NO_PROJECT_TIMEZONE,
  type ProjectSettings,
  type ProjectTimezone,
} from './project-file.ts'
import type { Workspace } from './workspace.ts'

export interface ProjectClockOptions {
  workspace: Workspace
  warehouse: Warehouse
  clock: Clock
}

export class ProjectClock {
  private current: ProjectTimezone = NO_PROJECT_TIMEZONE
  private currentSettings: ProjectSettings = DEFAULT_PROJECT_SETTINGS
  private defined: LocalTimeDefinition = { kind: 'undefined' }

  constructor(private readonly options: ProjectClockOptions) {}

  get timezone(): ProjectTimezone {
    return this.current
  }

  get settings(): ProjectSettings {
    return this.currentSettings
  }

  get weekStart(): WeekStart {
    return this.currentSettings.weekStart
  }

  get weekday(): Weekday {
    return weekdayOfWeekStart(this.currentSettings.weekStart)
  }

  get localTime(): LocalTimeDefinition {
    return this.defined
  }

  readonly moment: RunClock = () =>
    runMomentAt(
      this.options.clock(),
      this.current.timezone,
      weekdayOfWeekStart(this.currentSettings.weekStart),
    )

  async load(): Promise<ProjectTimezone> {
    const [read, settings] = await Promise.all([
      this.options.workspace.projectTimezone(),
      this.options.workspace.projectSettings(),
    ])
    if (
      this.defined.kind === 'undefined' ||
      this.defined.timezone !== read.timezone ||
      this.defined.weekStart !== settings.weekStart
    ) {
      this.defined = { kind: 'undefined' }
      await this.options.warehouse.defineLocalTime(read.timezone, settings.weekStart)
      this.defined = { kind: 'defined', timezone: read.timezone, weekStart: settings.weekStart }
    }
    this.current = read
    this.currentSettings = settings
    return read
  }
}
