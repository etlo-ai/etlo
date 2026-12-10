import { queryOptions } from '@tanstack/react-query'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function diffQuery(id: string) {
  return queryOptions({
    queryKey: queryKeys.changeDiff(id),
    queryFn: () => client.history.diff(id),
    staleTime: Infinity,
  })
}
