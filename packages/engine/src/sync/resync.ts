import type { SourceDef } from '../shared/types.ts'
export type ResyncOf = 'the source' | { stream: string }

export function streamsToResync(source: SourceDef, reached: readonly string[], of: ResyncOf): string[] {
  const turnedOff = (stream: string) => source.streams?.[stream]?.enabled === false
  const on = reached.filter((stream) => !turnedOff(stream))
  if (of === 'the source') {
    if (on.length === 0) throw new Error(nothingToResync(source))
    return on
  }
  if (turnedOff(of.stream)) throw new Error(streamOff(source, of.stream))
  if (!reached.includes(of.stream)) throw new Error(unknownStream(source, of.stream, on))
  return [of.stream]
}

export const resyncWhileSyncing = (source: SourceDef) =>
  `${source.name} is syncing now, so the resync didn't start. Resync once this sync ends, or stop it first.`

const nothingToResync = (source: SourceDef) =>
  `${source.name} has no stream that is on and has synced, so there is nothing to read again. Sync it instead.`

const unknownStream = (source: SourceDef, stream: string, on: string[]) =>
  `${source.name} has no stream "${stream}" that it has synced, so there is nothing to read again. ` +
  (on.length > 0 ? `Its streams: ${on.join(', ')}.` : 'Sync it first.')

const streamOff = (source: SourceDef, stream: string) =>
  `${stream} is turned off in ${source.name}, so it isn't read. Turn it on in the source's settings first; a ` +
  'resync after that reads it from its start.'
