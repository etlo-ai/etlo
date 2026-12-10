import { fieldShown } from '@etlo/connector-sdk/shown-fields'
import type { ConfigField } from '~/features/connectors/setup-progress'
import type { SourceOverview, SourceStreamsOutcome, StreamChanges } from '~/lib/engine'

type StreamSettings = SourceOverview['streams']

export type StreamPicks = Readonly<Record<string, boolean>>

export type StreamsLoad =
  | SourceStreamsOutcome
  | { status: 'locked' }
  | { status: 'loading' }
  | { status: 'unconfirmed'; hosts: string[] }

export function offStreams(settings: StreamSettings | undefined) {
  return Object.entries(settings ?? {})
    .filter(([, config]) => config.enabled === false)
    .map(([name]) => name)
}

export function streamChoice<S>(listed: S[] | null | undefined): S[] | null {
  return listed && listed.length > 0 ? listed : null
}

export function toggledStream(
  picks: StreamPicks,
  name: string,
  checked: boolean,
  baseEnabled: boolean,
): StreamPicks {
  if (checked === baseEnabled) {
    if (!(name in picks)) return picks
    const { [name]: _removed, ...rest } = picks
    return rest
  }
  return { ...picks, [name]: checked }
}

export function isStreamOn(name: string, baseEnabled: boolean, picks: StreamPicks): boolean {
  return picks[name] ?? baseEnabled
}

export function streamSettingsFromPicks(
  picks: StreamPicks,
  visibleNames?: ReadonlySet<string>,
): StreamChanges | undefined {
  const entries = Object.entries(picks)
    .filter(([name]) => !visibleNames || visibleNames.has(name))
    .map(([name, enabled]) => [name, { enabled }] as const)
  return entries.length > 0 ? Object.fromEntries(entries) : undefined
}

export function streamsLabel(
  connectorStreams: { name: string }[] | null | undefined,
  settings: StreamSettings,
  hasStreamTemplates = false,
) {
  if (hasStreamTemplates) return null
  const listed = streamChoice(connectorStreams)
  if (!listed) return null
  const off = new Set(offStreams(settings))
  const on = listed.filter((stream) => !off.has(stream.name)).length
  if (on === listed.length) return null
  return `${on} of ${listed.length} streams`
}

const SKIP_FOR_DISCOVERY: ReadonlySet<ConfigField['type']> = new Set([
  'boolean',
  'choice',
  'tables',
  'cursors',
  'snapshot-days',
])

function hasDiscoveryValue(field: ConfigField, value: unknown): boolean {
  if (field.type === 'structured_list') {
    if (!Array.isArray(value) || value.length === 0) return false
    const subFields = field.fields ?? []
    return value.some(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        subFields.every((sub) => {
          if (!sub.required) return true
          const subValue = (entry as Record<string, unknown>)[sub.key]
          if (Array.isArray(subValue)) return subValue.length > 0
          return subValue !== undefined && subValue !== null && String(subValue).trim() !== ''
        }),
    )
  }
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object' && value !== null) return true
  return value !== undefined && value !== null && String(value).trim() !== ''
}

export function streamsReadyForDiscovery(fields: ConfigField[], config: Record<string, unknown>): boolean {
  const shown = fieldShown(fields, (field) => String(config[field.key] ?? field.choices?.[0]?.value ?? ''))
  return fields.every(
    (field) =>
      !field.required ||
      !shown(field) ||
      SKIP_FOR_DISCOVERY.has(field.type) ||
      hasDiscoveryValue(field, config[field.key]),
  )
}

export function liveStreamsReadyForSubmit(load: StreamsLoad | null | undefined, picks: StreamPicks): boolean {
  if (!load) return true
  if (load.status !== 'loaded') return false
  if (load.streams.length === 0) return true
  return load.streams.some((stream) => isStreamOn(stream.name, stream.defaultSelected, picks))
}
