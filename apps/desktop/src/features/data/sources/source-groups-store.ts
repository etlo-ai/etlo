import type { QueryClient } from '@tanstack/react-query'
import {
  sourceGroupsReducer,
  type AttentionBefore,
  type Grouped,
} from '~/features/data/sources/source-groups-reducer'
import type { Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { createStore } from '~/lib/store'

function createSourceGroupsStore() {
  return createStore<
    AttentionBefore,
    {
      reportSources: (sources: Grouped[]) => void
      watchQueryClient: (queryClient: QueryClient) => () => void
    }
  >(new Set(), (read, publish) => {
    function reportSources(sources: Grouped[]) {
      publish(sourceGroupsReducer(read(), { type: 'sources-shown', sources }))
    }

    return {
      reportSources,
      watchQueryClient: (queryClient) => {
        const sync = () => {
          const overview = queryClient.getQueryData<Overview>(queryKeys.overview)
          if (overview) reportSources(overview.sources)
        }
        const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
          if (event.query.queryKey[0] === queryKeys.overview[0]) sync()
        })
        sync()
        return unsubscribe
      },
    }
  })
}

export const sourceGroupsStore = createSourceGroupsStore()
