import type { AgentUIMessage } from '~/lib/engine'

type Part = AgentUIMessage['parts'][number]

export type AddedSourceOutput = NonNullable<Extract<Part, { type: 'tool-add_source' }>['output']>

export type FirstSyncTone = 'running' | 'done' | 'error' | 'background'

export interface FirstSyncView {
  tone: FirstSyncTone
  label: string
  share: number | null
  streamsLine: string | null
  reading: string | null
  records: number | null
  error: string | null
}

export function firstSyncView(output: AddedSourceOutput, streaming: boolean): FirstSyncView {
  if (output.status === 'syncing') {
    const { streamsDone, streamsTotal, stream, records } = output.progress
    const tone = streaming ? 'running' : 'background'
    const label = streaming ? 'Syncing' : 'Syncing in the background'
    if (streamsTotal === 0) {
      return { tone, label, share: null, streamsLine: null, reading: null, records: null, error: null }
    }
    const streamsLine = `${streamsDone} of ${streamsTotal} streams`
    const share = streamsDone / streamsTotal
    return { tone, label, share, streamsLine, reading: streaming ? stream : null, records, error: null }
  }
  const { firstSync } = output
  const ended = { share: null, streamsLine: null, reading: null }
  if (firstSync.status === 'still running') {
    return { ...ended, tone: 'background', label: 'Syncing in the background', records: null, error: null }
  }
  if (firstSync.status === 'succeeded') {
    return { ...ended, tone: 'done', label: 'Synced', records: firstSync.records, error: null }
  }
  if (firstSync.status === 'failed' || firstSync.status === 'partial') {
    const error = firstSync.error ?? null
    const label = firstSync.status === 'failed' ? 'First sync failed' : 'First sync partly failed'
    return { ...ended, tone: 'error', label, records: firstSync.records, error }
  }
  return {
    ...ended,
    tone: 'error',
    label: `First sync ${firstSync.status}`,
    records: firstSync.records,
    error: null,
  }
}
