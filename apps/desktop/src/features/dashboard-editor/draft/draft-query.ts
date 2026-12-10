import type { Query, QueryClient } from '@tanstack/react-query'

export function standInWithinEdit(queryClient: QueryClient) {
  return <Data>(previous: Data | undefined, previousQuery: Query<Data, Error, Data> | undefined) =>
    previousQuery && queryClient.getQueryData(previousQuery.queryKey) === previous ? previous : undefined
}
