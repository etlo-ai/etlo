import { useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from '~/components/ui/toast'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

export function useSignInSource() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (sourceId: string) => client.sources.signIn(sourceId),
    onSuccess: (answer) => {
      if (!answer.signedIn) {
        toast({ title: 'Still not signed in', description: answer.reason, type: 'error' })
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.overview }),
    onError: (error) => reportError(error, 'sign in'),
  })
}
