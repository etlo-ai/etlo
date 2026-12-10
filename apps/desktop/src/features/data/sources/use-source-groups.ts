import { useQueryClient } from '@tanstack/react-query'
import { groupSources } from '~/features/data/sources/source-groups-reducer'
import { sourceGroupsStore } from '~/features/data/sources/source-groups-store'
import type { SourceState } from '~/features/data/sources/source-state'
import { useMount, useStore } from '~/lib/effect-store'

export function useSourceGroups<T extends { id: string; state: SourceState }>(sources: T[]) {
  const queryClient = useQueryClient()
  useMount(() => sourceGroupsStore.watchQueryClient(queryClient))
  const before = useStore(sourceGroupsStore)
  return groupSources(sources, before)
}
