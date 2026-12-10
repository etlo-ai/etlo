import { QueryClient } from '@tanstack/react-query'

const WITHOUT_WAITING_TO_BE_ONLINE = 'always'
const INACTIVE_QUERY_GC_MS = 60_000

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: Infinity,
        gcTime: INACTIVE_QUERY_GC_MS,
        refetchOnWindowFocus: false,
        refetchOnReconnect: true,
        retry: 1,
        networkMode: WITHOUT_WAITING_TO_BE_ONLINE,
      },
      mutations: { networkMode: WITHOUT_WAITING_TO_BE_ONLINE },
    },
  })
}
