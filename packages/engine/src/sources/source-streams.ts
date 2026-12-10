import {
  redact,
  secretNamed,
  syncedStreams,
  type CallContext,
  type ConnectorSpec,
  type LandedNames,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { z } from 'zod'
import type { ConnectorSession } from '../connector-process/launcher.ts'
import type { ConnectorInfo, StreamValidation } from '../connectors/registry.ts'
import type { SourceDef, StreamConfig } from '../shared/types.ts'

export const deleteHandlingSchema = z.enum(['remove', 'mark'])

export const streamSettingsSchema = z.record(
  z.string(),
  z.object({
    enabled: z.boolean().optional(),
    deletes: deleteHandlingSchema.optional(),
  }),
)

export type StreamSettingsInput = z.infer<typeof streamSettingsSchema>

export interface DiscoveredStream {
  name: string
  syncMode: 'snapshot' | 'incremental'
  primaryKey: string[]
  columns: number
  defaultSelected: boolean
  enabled: boolean
  templateId: string | null
  unavailable: string | null
}

function enabledFlag(enabled: boolean | undefined, keepEnabledTrue: boolean): Pick<StreamConfig, 'enabled'> {
  if (enabled === false) return { enabled: false }
  if (enabled === true && keepEnabledTrue) return { enabled: true }
  return {}
}

function streamEntry(
  saved: StreamConfig | undefined,
  change: StreamSettingsInput[string],
  keepEnabledTrue: boolean,
): StreamConfig | undefined {
  const deletes = change.deletes ?? saved?.deletes
  const entry: StreamConfig = {
    ...(saved?.mode ? { mode: saved.mode } : {}),
    ...(deletes ? { deletes } : {}),
    ...enabledFlag(change.enabled ?? saved?.enabled, keepEnabledTrue),
  }
  return Object.keys(entry).length > 0 ? entry : undefined
}

function validateStreamNames(
  validation: Exclude<StreamValidation, { kind: 'none' }>,
  label: string,
  names: string[],
) {
  if (validation.kind === 'static') {
    const unknown = names.filter((name) => !validation.streams.includes(name))
    if (unknown.length === 0) return
    const quoted = unknown.map((name) => `"${name}"`).join(', ')
    throw new Error(`${label} has no stream ${quoted}. Its streams: ${validation.streams.join(', ')}`)
  }
  if (names.some((name) => name.trim() === '')) throw new Error(`${label} stream names cannot be blank.`)
}

function requireAtLeastOneEnabled(
  validation: Exclude<StreamValidation, { kind: 'none' }>,
  label: string,
  merged: Record<string, StreamConfig>,
) {
  if (validation.kind === 'static') {
    if (validation.streams.every((name) => merged[name]?.enabled === false)) {
      throw new Error(`Turn on at least one stream of ${label}.`)
    }
    return
  }
  if (validation.hasOptOutTemplate) return
  const anyStaticOn = validation.staticStreams.some((name) => merged[name]?.enabled !== false)
  const anyExplicitOn = Object.values(merged).some((entry) => entry.enabled === true)
  if (!anyStaticOn && !anyExplicitOn) throw new Error(`Turn on at least one stream of ${label}.`)
}

function keepsExplicitEnabled(
  validation: Exclude<StreamValidation, { kind: 'none' }>,
  staticSet: ReadonlySet<string>,
  name: string,
) {
  return validation.kind === 'dynamic' && validation.hasOptInTemplate && !staticSet.has(name)
}

export function mergedStreamSettings(
  validation: StreamValidation,
  label: string,
  saved: Record<string, StreamConfig> | undefined,
  changes: StreamSettingsInput,
) {
  if (validation.kind === 'none') {
    throw new Error(`${label} has no stream list to choose from; every stream of it syncs.`)
  }
  validateStreamNames(validation, label, Object.keys(changes))
  const staticSet = new Set(validation.kind === 'static' ? validation.streams : validation.staticStreams)
  const merged = { ...saved }
  for (const [name, change] of Object.entries(changes)) {
    const entry = streamEntry(saved?.[name], change, keepsExplicitEnabled(validation, staticSet, name))
    if (entry) merged[name] = entry
    else delete merged[name]
  }
  requireAtLeastOneEnabled(validation, label, merged)
  return Object.keys(merged).length > 0 ? merged : undefined
}

export function staticDiscoveredStreams(
  spec: ConnectorSpec,
  saved: Record<string, StreamConfig> | undefined,
): DiscoveredStream[] {
  return syncedStreams(spec).map((stream) => ({
    name: stream.name,
    syncMode: stream.incremental ? 'incremental' : 'snapshot',
    primaryKey: stream.primaryKey,
    columns: Object.keys(stream.schema.properties).length,
    defaultSelected: true,
    enabled: saved?.[stream.name]?.enabled !== false,
    templateId: null,
    unavailable: null,
  }))
}

function assertNoSecretStreamNames(discovered: readonly StreamSchema[], secrets: Record<string, string>) {
  const streamLeaks = secretNamed(
    discovered.map(({ name }) => name),
    secrets,
  )
  if (streamLeaks.length > 0) {
    throw new Error(
      `The connector names a stream with one of the source's secret values (${streamLeaks.join(', ')}), ` +
        "so discovery returned nothing rather than show it. Take the value out of the source's settings.",
    )
  }
  const columnNames = discovered.flatMap(({ columns, sourceNames }) => [
    ...Object.keys(columns),
    ...Object.values(sourceNames?.columnSources ?? {}),
  ])
  const columnLeaks = secretNamed(columnNames, secrets)
  if (columnLeaks.length > 0) {
    throw new Error(
      `The connector names a column with one of the source's secret values (${columnLeaks.join(', ')}), ` +
        'so discovery returned nothing rather than show it.',
    )
  }
}

function templateIdOf(stream: StreamSchema, staticNames: ReadonlySet<string>): string | null {
  if (staticNames.has(stream.name)) return null
  const source = stream.sourceNames?.stream
  if (!source) return null
  const colon = source.indexOf(':')
  return colon > 0 ? source.slice(0, colon) : null
}

function discoveredStreamsOf(
  spec: ConnectorSpec,
  discovered: readonly StreamSchema[],
  saved: Record<string, StreamConfig> | undefined,
  secrets: Record<string, string>,
): DiscoveredStream[] {
  assertNoSecretStreamNames(discovered, secrets)
  const staticNames = new Set(syncedStreams(spec).map((stream) => stream.name))
  return discovered.map((stream) => {
    const defaultSelected = stream.defaultSelected !== false
    const enabled = saved?.[stream.name]?.enabled ?? defaultSelected
    return {
      name: stream.name,
      syncMode: stream.syncMode,
      primaryKey: stream.primaryKey,
      columns: Object.keys(stream.columns).length,
      defaultSelected,
      enabled,
      templateId: templateIdOf(stream, staticNames),
      unavailable: stream.unavailable === undefined ? null : redact(stream.unavailable, secrets),
    }
  })
}

export function declarativeSpecOf(connector: ConnectorInfo): ConnectorSpec {
  if (connector.target.kind !== 'declarative') {
    throw new Error(`${connector.name} has no stream list to discover`)
  }
  return connector.target.spec
}

function selectedStreamNames(saved: SourceDef | undefined): string[] {
  return Object.entries(saved?.streams ?? {})
    .filter(([, cfg]) => cfg.enabled !== false)
    .map(([name]) => name)
}

export async function discoverDraftStreams(
  spec: ConnectorSpec,
  saved: SourceDef | undefined,
  landed: LandedNames[],
  session: ConnectorSession,
  ctx: CallContext,
) {
  const selected = selectedStreamNames(saved)
  const discovered = await session.discover(ctx, {
    landed,
    ...(selected.length > 0 ? { selected } : {}),
  })
  return { streams: discoveredStreamsOf(spec, discovered, saved?.streams, ctx.secrets) }
}
