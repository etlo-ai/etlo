import type { DuckDBConnection } from '@duckdb/node-api'
import { UTC, type Timezone, type WeekStart } from '@etlo/calendar'
import { literal } from './sql.ts'

export const LOCAL_TIME = 'local_time'

export const LOCAL_DAY_START = 'local_day_start'

export const LOCAL_WEEK_START = 'local_week_start'

const FAST_START_YEAR = 2015
const FAST_END_YEAR = 2035
const PROBE_DAYS = 15
const PROBE_STEPS = 488
const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const SECOND_MS = 1_000
const REFINEMENT_STEPS_MS = [HOUR_MS, MINUTE_MS, SECOND_MS] as const

interface OffsetSpan {
  readonly startMs: number
  readonly endMs: number
  readonly offsetMinutes: number
}

interface ProbeRow {
  readonly ms: number
  readonly offset: number
}

interface TransitionWindow {
  readonly startMs: number
  readonly endMs: number
  readonly startOffset: number
}

const cachedSql = new Map<string, string>()

function twoDigits(value: number): string {
  return String(value).padStart(2, '0')
}

function formatUtcTimestamp(ms: number): string {
  const date = new Date(ms)
  const y = date.getUTCFullYear()
  const m = twoDigits(date.getUTCMonth() + 1)
  const d = twoDigits(date.getUTCDate())
  const hh = twoDigits(date.getUTCHours())
  const mm = twoDigits(date.getUTCMinutes())
  const ss = twoDigits(date.getUTCSeconds())
  return `${y}-${m}-${d} ${hh}:${mm}:${ss}`
}

async function queryOffsets(conn: DuckDBConnection, sql: string): Promise<ProbeRow[]> {
  const reader = await conn.runAndReadAll(sql)
  return reader.getRowObjects().map((row) => ({
    ms: Number(row.ms),
    offset: Number(row.offset_minutes),
  }))
}

async function queryCoarseProbes(conn: DuckDBConnection, zone: string): Promise<ProbeRow[]> {
  // DuckDB: timezone('UTC', ts) interprets bare UTC timestamps as timestamptz independent of session TimeZone.
  return queryOffsets(
    conn,
    `
      select
        epoch_ms(ts)::bigint as ms,
        date_diff('minute', ts, cast(timezone(${zone}, timezone('UTC', ts)) as timestamp))::integer as offset_minutes
      from (
        select timestamp '${FAST_START_YEAR}-01-01 00:00:00' + interval (i * ${PROBE_DAYS}) day as ts
        from range(${PROBE_STEPS}) t(i)
        union all
        select timestamp '${FAST_END_YEAR}-01-01 00:00:00'
      )
      where ts <= timestamp '${FAST_END_YEAR}-01-01 00:00:00'
      order by ts
    `,
  )
}

function collectWindows(probes: readonly ProbeRow[]): TransitionWindow[] {
  const windows: TransitionWindow[] = []
  for (let i = 1; i < probes.length; i++) {
    const previous = probes[i - 1]
    const current = probes[i]
    if (previous && current && previous.offset !== current.offset) {
      windows.push({ startMs: previous.ms, endMs: current.ms, startOffset: previous.offset })
    }
  }
  return windows
}

async function refineWindows(
  conn: DuckDBConnection,
  zone: string,
  windows: readonly TransitionWindow[],
  stepMs: number,
): Promise<TransitionWindow[]> {
  if (windows.length === 0) return []
  const values = windows.map((w, idx) => `(${idx}, ${w.startMs}::bigint, ${w.endMs}::bigint)`).join(', ')
  const reader = await conn.runAndReadAll(`
    with windows(idx, start_ms, end_ms) as (values ${values}),
    samples as (
      select
        w.idx,
        least(w.start_ms + (g.step * ${stepMs}::bigint), w.end_ms) as ms
      from windows w,
      lateral range(0, ((w.end_ms - w.start_ms + ${stepMs}::bigint - 1) // ${stepMs}::bigint) + 1) g(step)
    )
    select
      idx,
      ms,
      date_diff(
        'minute',
        epoch_ms(ms),
        cast(timezone(${zone}, timezone('UTC', epoch_ms(ms))) as timestamp)
      )::integer as offset_minutes
    from samples
    order by idx, ms
  `)
  const rows = reader.getRowObjects()
  const refined = new Map<number, TransitionWindow>()
  let lastByIdx = new Map<number, ProbeRow>()
  for (const raw of rows) {
    const idx = Number(raw.idx)
    const sample: ProbeRow = { ms: Number(raw.ms), offset: Number(raw.offset_minutes) }
    const previous = lastByIdx.get(idx)
    if (previous && !refined.has(idx) && previous.offset !== sample.offset) {
      refined.set(idx, { startMs: previous.ms, endMs: sample.ms, startOffset: previous.offset })
    }
    lastByIdx.set(idx, sample)
  }
  return windows.map((window, idx) => refined.get(idx) ?? window)
}

async function computeOffsetSpans(conn: DuckDBConnection, timezone: Timezone): Promise<OffsetSpan[]> {
  const zone = literal(timezone)
  const probes = await queryCoarseProbes(conn, zone)
  const first = probes[0]
  const last = probes.at(-1)
  if (!first || !last) return []
  let windows = collectWindows(probes)
  for (const stepMs of REFINEMENT_STEPS_MS) {
    windows = await refineWindows(conn, zone, windows, stepMs)
  }
  const endOffsets = await queryOffsets(
    conn,
    windows.length === 0
      ? `select ${first.ms}::bigint as ms, ${first.offset}::integer as offset_minutes`
      : `
        select
          ms,
          date_diff(
            'minute',
            epoch_ms(ms),
            cast(timezone(${zone}, timezone('UTC', epoch_ms(ms))) as timestamp)
          )::integer as offset_minutes
        from (values ${windows.map((w) => `(${w.endMs}::bigint)`).join(', ')}) t(ms)
      `,
  )
  const spans: OffsetSpan[] = []
  let spanStart = first.ms
  let currentOffset = first.offset
  for (let i = 0; i < windows.length; i++) {
    const window = windows[i]
    const next = endOffsets[i]
    if (!window || !next) continue
    spans.push({ startMs: spanStart, endMs: window.endMs, offsetMinutes: currentOffset })
    spanStart = window.endMs
    currentOffset = next.offset
  }
  spans.push({ startMs: spanStart, endMs: last.ms, offsetMinutes: currentOffset })
  return spans
}

function shiftTimestampExpr(offsetMinutes: number): string {
  if (offsetMinutes === 0) return 'cast(x as timestamp)'
  if (offsetMinutes > 0) return `cast(x as timestamp) + interval ${offsetMinutes} minute`
  return `cast(x as timestamp) - interval ${-offsetMinutes} minute`
}

function buildOffsetMinutesTree(spans: readonly OffsetSpan[]): string {
  const first = spans[0]
  if (first === undefined) return '0'
  if (spans.length === 1) return String(first.offsetMinutes)
  const mid = Math.floor(spans.length / 2)
  const pivot = spans[mid]
  if (pivot === undefined) return String(first.offsetMinutes)
  const boundary = formatUtcTimestamp(pivot.startMs)
  const left = buildOffsetMinutesTree(spans.slice(0, mid))
  const right = buildOffsetMinutesTree(spans.slice(mid))
  return `case when cast(x as timestamp) < timestamp '${boundary}' then (${left}) else (${right}) end`
}

function fastShiftExpr(spans: readonly OffsetSpan[]): string {
  if (spans.length === 1 && spans[0] !== undefined) return shiftTimestampExpr(spans[0].offsetMinutes)
  return `cast(x as timestamp) + to_minutes(${buildOffsetMinutesTree(spans)})`
}

async function localTimeMacro(conn: DuckDBConnection, timezone: Timezone): Promise<string> {
  if (timezone === UTC) {
    return `
      create or replace macro ${LOCAL_TIME}(x) as
        case when typeof(x) in ('TIMESTAMP', 'DATE') then cast(x as timestamp)
        else cast(timezone('UTC', cast(x as timestamptz)) as timestamp) end;
    `
  }
  const zone = literal(timezone)
  const spans = await computeOffsetSpans(conn, timezone)
  const first = spans[0]
  const last = spans.at(-1)
  if (first === undefined || last === undefined) {
    return `
      create or replace macro ${LOCAL_TIME}(x) as
        case when typeof(x) = 'DATE' then cast(x as timestamp)
        else cast(timezone(${zone}, cast(x as timestamptz)) as timestamp) end;
    `
  }
  const start = formatUtcTimestamp(first.startMs)
  const end = formatUtcTimestamp(last.endMs)
  const fastShift = fastShiftExpr(spans)
  return `
    create or replace macro ${LOCAL_TIME}(x) as
      case when typeof(x) = 'DATE' then cast(x as timestamp)
      when typeof(x) = 'TIMESTAMP'
        and cast(x as timestamp) >= timestamp '${start}'
        and cast(x as timestamp) < timestamp '${end}'
        then (${fastShift})
      else cast(timezone(${zone}, cast(x as timestamptz)) as timestamp) end;
  `
}

function localDayStartMacro(timezone: Timezone): string {
  if (timezone === UTC) {
    return `
      create or replace macro ${LOCAL_DAY_START}(col, day) as
        cast(cast(day as date) as timestamp);
    `
  }
  const zone = literal(timezone)
  return `
    create or replace macro ${LOCAL_DAY_START}(col, day) as
      case when typeof(col) = 'DATE' then cast(cast(day as date) as timestamp)
      else cast(timezone('UTC', least(
        timezone(${zone}, cast(cast(day as date) as timestamp)),
        timezone(${zone}, cast(cast(day as date) as timestamp) - interval 1 hour) + interval 1 hour
      )) as timestamp) end;
  `
}

function localWeekStartMacro(weekStart: WeekStart): string {
  if (weekStart === 'sunday') {
    return `
      create or replace macro ${LOCAL_WEEK_START}(x) as
        date_trunc('week', cast(x as timestamp) + interval 1 day) - interval 1 day;
    `
  }
  return `
    create or replace macro ${LOCAL_WEEK_START}(x) as
      date_trunc('week', cast(x as timestamp));
  `
}

export async function installLocalTimeFunctions(
  conn: DuckDBConnection,
  timezone: Timezone,
  weekStart: WeekStart = 'monday',
) {
  const key = `${timezone}|${weekStart}`
  let sql = cachedSql.get(key)
  if (sql === undefined) {
    sql = `${await localTimeMacro(conn, timezone)}\n${localDayStartMacro(timezone)}\n${localWeekStartMacro(weekStart)}`
    cachedSql.set(key, sql)
  }
  await conn.run(sql)
}

export type LocalTimeDefinition =
  | { kind: 'undefined' }
  | { kind: 'defined'; timezone: Timezone; weekStart: WeekStart }
