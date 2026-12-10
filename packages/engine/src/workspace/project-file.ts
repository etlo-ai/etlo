import { UTC, parseTimezone, parseWeekStart, type Timezone, type WeekStart } from '@etlo/calendar'
import { errorMessage } from '@etlo/connector-sdk'

export const PROJECT_FILE = 'project.json'

const DEFAULT_PROJECT_CURRENCY = 'USD'
const DEFAULT_PROJECT_WEEK_START: WeekStart = 'monday'
const MAX_PROJECT_NAME = 80

export type ProjectTimezone =
  | { kind: 'named'; timezone: Timezone }
  | { kind: 'missing'; timezone: typeof UTC }
  | { kind: 'problem'; timezone: typeof UTC; problem: string }

export interface ProjectSettings {
  timezone: Timezone
  name: string | null
  currency: string
  weekStart: WeekStart
  problem?: string
}

export interface ProjectSettingsPatch {
  timezone?: Timezone
  name?: string | null
  currency?: string
  weekStart?: WeekStart
}

export const NO_PROJECT_TIMEZONE: ProjectTimezone = { kind: 'missing', timezone: UTC }

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  timezone: UTC,
  name: null,
  currency: DEFAULT_PROJECT_CURRENCY,
  weekStart: DEFAULT_PROJECT_WEEK_START,
}

const MAX_QUOTED = 80

const FALLBACK = `so days start at midnight UTC. Write a timezone such as "Europe/Berlin" or "UTC" there, or undo the change that broke it in History.`

let supportedCurrencies: ReadonlySet<string> | null = null

function currencySet(): ReadonlySet<string> | null {
  if (supportedCurrencies !== null) return supportedCurrencies
  const supportedValuesOf = (Intl as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf
  if (typeof supportedValuesOf !== 'function') return null
  try {
    supportedCurrencies = new Set(supportedValuesOf('currency').map((code) => code.toUpperCase()))
    return supportedCurrencies
  } catch {
    return null
  }
}

export function parseCurrencyCode(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const code = value.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(code)) return null
  const known = currencySet()
  if (known !== null && !known.has(code)) return null
  return code
}

export function parseProjectName(
  value: unknown,
): { ok: true; name: string | null } | { ok: false; problem: string } {
  if (value === null) return { ok: true, name: null }
  if (typeof value !== 'string') return { ok: false, problem: 'must be a string or null' }
  const trimmed = value.trim()
  if (trimmed === '') return { ok: true, name: null }
  if (trimmed.length > MAX_PROJECT_NAME) {
    return { ok: false, problem: `must be at most ${MAX_PROJECT_NAME} characters` }
  }
  return { ok: true, name: trimmed }
}

function quoted(value: unknown) {
  const text = JSON.stringify(value) ?? String(value)
  return text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED)}…` : text
}

const projectTimezoneProblem = (problem: string): ProjectTimezone => ({
  kind: 'problem',
  timezone: UTC,
  problem,
})

export function readProjectTimezone(text: string | null): ProjectTimezone {
  if (text === null) return NO_PROJECT_TIMEZONE
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch (error) {
    return projectTimezoneProblem(`${PROJECT_FILE} is not JSON (${errorMessage(error)}), ${FALLBACK}`)
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file)) {
    return projectTimezoneProblem(
      `${PROJECT_FILE} is ${quoted(file)}, not an object with a "timezone", ${FALLBACK}`,
    )
  }
  const named = (file as { timezone?: unknown }).timezone
  if (named === undefined) return { kind: 'named', timezone: UTC }
  const timezone = typeof named === 'string' ? parseTimezone(named) : null
  if (timezone === null) {
    return projectTimezoneProblem(
      `${PROJECT_FILE} names the timezone ${quoted(named)}, which is not a timezone this engine knows, ${FALLBACK}`,
    )
  }
  return { kind: 'named', timezone }
}

export function readProjectSettings(text: string | null): ProjectSettings {
  const tz = readProjectTimezone(text)
  if (text === null) return DEFAULT_PROJECT_SETTINGS
  if (tz.kind === 'problem') return { ...DEFAULT_PROJECT_SETTINGS, problem: tz.problem }

  const raw = JSON.parse(text) as Record<string, unknown>
  const problems: string[] = []

  let name: string | null = null
  if (raw.name !== undefined) {
    const parsedName = parseProjectName(raw.name)
    if (parsedName.ok) name = parsedName.name
    else problems.push(`${PROJECT_FILE} has an invalid "name" (${parsedName.problem}).`)
  }

  let currency = DEFAULT_PROJECT_CURRENCY
  if (raw.currency !== undefined) {
    const parsedCurrency = parseCurrencyCode(raw.currency)
    if (parsedCurrency !== null) {
      currency = parsedCurrency
    } else {
      problems.push(
        `${PROJECT_FILE} names currency ${quoted(raw.currency)}, which is not a 3-letter ISO currency code; using ${DEFAULT_PROJECT_CURRENCY}.`,
      )
    }
  }

  let weekStart: WeekStart = DEFAULT_PROJECT_WEEK_START
  if (raw.weekStart !== undefined) {
    const parsedWeekStart = parseWeekStart(raw.weekStart)
    if (parsedWeekStart !== null) {
      weekStart = parsedWeekStart
    } else {
      problems.push(
        `${PROJECT_FILE} sets weekStart to ${quoted(raw.weekStart)}, expected "monday" or "sunday"; using "${DEFAULT_PROJECT_WEEK_START}".`,
      )
    }
  }

  return {
    timezone: tz.timezone,
    name,
    currency,
    weekStart,
    ...(problems.length > 0 ? { problem: problems.join(' ') } : {}),
  }
}

function projectFileObject(text: string | null): Record<string, unknown> {
  if (text === null) return {}
  try {
    const file: unknown = JSON.parse(text)
    return typeof file === 'object' && file !== null && !Array.isArray(file)
      ? (file as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function projectFileWithTimezone(text: string | null, timezone: Timezone) {
  return `${JSON.stringify({ ...projectFileObject(text), timezone }, null, 2)}\n`
}

export function projectFileWithSettings(text: string | null, patch: ProjectSettingsPatch) {
  const next: Record<string, unknown> = { ...projectFileObject(text) }
  if (patch.timezone !== undefined) next.timezone = patch.timezone
  if (patch.name !== undefined) {
    if (patch.name === null) delete next.name
    else next.name = patch.name
  }
  if (patch.currency !== undefined) next.currency = patch.currency
  if (patch.weekStart !== undefined) next.weekStart = patch.weekStart
  return `${JSON.stringify(next, null, 2)}\n`
}
