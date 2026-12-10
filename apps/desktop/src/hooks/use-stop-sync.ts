import { useMutation, useQueryClient } from '@tanstack/react-query'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

export function useStopSync() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (sourceIds: string[]) => Promise.all(sourceIds.map((id) => client.sources.stopSync(id))),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.overview }),
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all }),
      ])
    },
    onError: (error) => reportError(error, 'stop the sync'),
  })
}
