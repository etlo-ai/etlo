import { useMutation } from '@tanstack/react-query'
import { useAskInNewChat } from '~/features/shell/editor-column'
import { client } from '~/lib/engine'
import { reportError } from '~/lib/errors'

export interface FixTarget {
  sourceId: string
  stream: string
}

export function useFixWithAgent() {
  const askInNewChat = useAskInNewChat()
  return useMutation({
    mutationFn: ({ sourceId, stream }: FixTarget) => client.sources.repair(sourceId, stream),
    onSuccess: ({ message }) => askInNewChat(message),
    onError: (error) => reportError(error, 'open a chat to fix the stream'),
  })
}

export function useFixModelWithAgent() {
  const askInNewChat = useAskInNewChat()
  return useMutation({
    mutationFn: (model: string) => client.models.repair(model),
    onSuccess: ({ message }) => askInNewChat(message),
    onError: (error) => reportError(error, 'open a chat to fix the model'),
  })
}
