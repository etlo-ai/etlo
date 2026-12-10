import { type QueryClient, QueryObserver, useQuery } from '@tanstack/react-query'
import { agentReady, isRunning, withStatus } from '~/features/chat/agent-choices'
import { client, getEngine, type AgentSetup, type SignInStatus } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export const setupStatusQuery = { queryKey: queryKeys.agentSetup, queryFn: client.signIns.status }

export function useAgentPanel() {
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const runsOnSignIn = settings.data?.runsOn !== 'apiKey'
  const setup = useQuery({ ...setupStatusQuery, enabled: runsOnSignIn })
  const engine = useQuery({ queryKey: queryKeys.engine, queryFn: getEngine, staleTime: Infinity })
  const unreadable = settings.isError || setup.isError
  const ready = unreadable || agentReady(settings.data, setup.data)
  return {
    settings,
    engine,
    ready,
    settled: ready === false || (ready === true && engine.data !== undefined) || engine.isError,
  }
}

// React Query: useQuery has no callback for new data, so this listens at the query's cache entry.
export function hearSetupStatus(queryClient: QueryClient, hear: (setup: AgentSetup | undefined) => void) {
  const observer = new QueryObserver(queryClient, { ...setupStatusQuery, enabled: false })
  const stop = observer.subscribe((result) => hear(result.data))
  hear(observer.getCurrentResult().data)
  return stop
}

export function cacheSignInAnswer(queryClient: QueryClient, answer: SignInStatus) {
  queryClient.setQueryData<AgentSetup>(queryKeys.agentSetup, (data) => withStatus(data, answer))
  void queryClient.invalidateQueries({ queryKey: queryKeys.agentSetup })
  if (!isRunning(answer)) void queryClient.invalidateQueries({ queryKey: queryKeys.settings })
}
