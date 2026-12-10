import { needsAttention, type SourceState } from '~/features/data/sources/source-state'

export interface Grouped {
  id: string
  state: SourceState
}

export type AttentionBefore = ReadonlySet<string>

export type SourceGroupsEvent = { type: 'sources-shown'; sources: Grouped[] }

export function sourceGroupsReducer(before: AttentionBefore, event: SourceGroupsEvent): AttentionBefore {
  const after = attentionIds(event.sources, before)
  const same = after.size === before.size && [...after].every((id) => before.has(id))
  return same ? before : after
}

export function groupSources<T extends Grouped>(sources: T[], before: AttentionBefore) {
  const attends = (source: T) =>
    source.state.kind === 'syncing' ? before.has(source.id) : needsAttention(source.state)
  return {
    attention: sources.filter(attends),
    healthy: sources.filter((source) => !attends(source)),
  }
}

export const attentionAtStart = (sources: Grouped[]): AttentionBefore => attentionIds(sources, new Set())

const attentionIds = (sources: Grouped[], before: AttentionBefore): AttentionBefore =>
  new Set(groupSources(sources, before).attention.map((source) => source.id))
