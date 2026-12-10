import { normalizeStreams, type StreamLayout, type StreamSchema } from '@etlo/connector-sdk'
import type { DeleteHandling, SourceDef, StreamConfig, WriteMode } from '../shared/types.ts'
import { DELETE_HANDLINGS, WRITE_MODES } from './destination.ts'
import { currentView } from './duckdb-destination.ts'

export interface PlannedStream {
  stream: StreamSchema
  mode: WriteMode
  deletes: DeleteHandling
  layout: StreamLayout
}

function defaultMode(stream: StreamSchema): WriteMode {
  if (stream.primaryKey.length > 0) return 'merge'
  return stream.syncMode === 'snapshot' ? 'overwrite' : 'append'
}

function deletesProblem(
  source: SourceDef,
  stream: StreamSchema,
  mode: WriteMode,
  config: StreamConfig | undefined,
): string | null {
  if (config?.deletes === undefined) return null
  const setting = `streams.${stream.name}.deletes in sources/${source.id}.json`
  if (!DELETE_HANDLINGS.includes(config.deletes)) {
    return `${stream.name}: unknown deletes "${config.deletes}". Set ${setting} to ${DELETE_HANDLINGS.join(' or ')}.`
  }
  if (mode === 'append_history') {
    return (
      `${stream.name}: deletes does not apply in append_history mode, which always keeps deleted versions. ` +
      `Remove ${setting}, or set streams.${stream.name}.mode to merge, overwrite or append.`
    )
  }
  return null
}

function resolvedDeletes(
  source: SourceDef,
  mode: WriteMode,
  config: StreamConfig | undefined,
): DeleteHandling {
  if (mode === 'append_history') return 'mark'
  const setting = config?.deletes ?? source.deletes ?? 'mark'
  return DELETE_HANDLINGS.includes(setting) ? setting : 'mark'
}

function modeProblem(source: SourceDef, stream: StreamSchema, mode: string): string | null {
  const setting = `streams.${stream.name}.mode in sources/${source.id}.json`
  if (!WRITE_MODES.includes(mode as WriteMode)) {
    return `${stream.name}: unknown mode "${mode}". Set ${setting} to one of ${WRITE_MODES.join(', ')}.`
  }
  if ((mode === 'merge' || mode === 'append_history') && stream.primaryKey.length === 0) {
    const keyless = stream.syncMode === 'incremental' ? 'overwrite or append' : 'overwrite'
    const unset =
      stream.syncMode === 'incremental'
        ? 'appends what each sync reads'
        : 'reads the table whole on every sync'
    return `${stream.name} has no primary key, and ${mode} needs one. Set ${setting} to ${keyless}, or remove it, which ${unset}.`
  }
  if (mode === 'append' && stream.syncMode !== 'incremental') {
    return (
      `${stream.name}: append needs a stream the connector reads incrementally: a full read appended every sync ` +
      `would add a complete copy each time. Set ${setting} to overwrite, merge or append_history.`
    )
  }
  return null
}

function duplicateNameProblems(discovered: StreamSchema[]) {
  const seen = new Set<string>()
  const problems: string[] = []
  for (const { name } of discovered) {
    if (seen.has(name)) {
      problems.push(`The connector declares two streams named "${name}"; rename one in the connector spec.`)
    }
    seen.add(name)
  }
  return problems
}

function reservedNameProblems(discovered: string[], planned: string[]) {
  const problems: string[] = []
  const syncing = new Set(planned)
  for (const name of discovered) {
    const view = currentView(name)
    if (!syncing.has(view)) continue
    problems.push(
      `Stream "${view}" can't be synced: the name is reserved for the current view of "${name}". ` +
        `Rename the stream in the connector spec, or turn "${view}" off with "enabled": false.`,
    )
  }
  return problems
}

export interface PlanOptions {
  allowAbsentStreams?: boolean
}

export function planStreams(
  source: SourceDef,
  discovered: StreamSchema[],
  heldOut: ReadonlySet<string> = new Set(),
  options: PlanOptions = {},
) {
  const problems: string[] = []
  if (source.deletes !== undefined && !DELETE_HANDLINGS.includes(source.deletes)) {
    problems.push(`deletes: unknown value "${source.deletes}". Set it to ${DELETE_HANDLINGS.join(' or ')}`)
  }
  const settings = source.streams ?? {}
  const names = new Set(discovered.map((s) => s.name))
  if (!options.allowAbsentStreams) {
    for (const name of Object.keys(settings)) {
      if (!names.has(name)) problems.push(`streams.${name}: the connector has no stream "${name}"`)
    }
  }

  const plan: PlannedStream[] = []
  for (const { stream, layout } of normalizeStreams(discovered)) {
    const config = settings[stream.name]
    if (config?.enabled === false) continue
    if (config?.enabled === undefined && stream.defaultSelected === false) continue
    const mode = config?.mode ?? defaultMode(stream)
    const problem =
      stream.unavailable === undefined
        ? (modeProblem(source, stream, mode) ?? deletesProblem(source, stream, mode, config))
        : null
    const deletes = resolvedDeletes(source, mode, config)
    plan.push({
      stream: problem === null ? stream : { ...stream, unavailable: problem },
      mode,
      deletes,
      layout,
    })
  }
  const planned = plan.map(({ stream }) => stream.name)
  problems.push(...duplicateNameProblems(discovered))
  problems.push(...reservedNameProblems([...names], planned))
  if (problems.length > 0) {
    throw new Error(`Invalid stream settings in sources/${source.id}.json: ${problems.join('; ')}`)
  }
  return plan.filter(({ stream }) => !heldOut.has(stream.name))
}
