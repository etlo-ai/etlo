import { useMutation, useQueryClient } from '@tanstack/react-query'
import { client, type AgentSettings } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export type AgentProvider = AgentSettings['providers'][number]

export function useSaveAgentSettings() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: Parameters<typeof client.settings.set>[0]) => client.settings.set(input),
    onSuccess: (next, input) => {
      queryClient.setQueryData(queryKeys.settings, next)
      if (input.apiKey) void queryClient.invalidateQueries({ queryKey: queryKeys.agentModels.all })
      if (input.runsOn) void queryClient.invalidateQueries({ queryKey: queryKeys.agentSetup })
    },
  })
}
