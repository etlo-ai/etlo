import { useQuery } from '@tanstack/react-query'
import { hostSettings, typedHostsOf } from '~/features/connectors/typed-hosts'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import { client, EngineError, type DraftInput, type FormConnector } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { streamsReadyForDiscovery, type StreamsLoad } from '../database/stream-selection'

const SETTLE_MS = 400

export async function discoverStreams(
  input: DraftInput,
  configFields: FormConnector['configFields'],
  api: Pick<typeof client.sources, 'streams' | 'hosts'> = client.sources,
): Promise<StreamsLoad> {
  try {
    return await api.streams(input)
  } catch (error) {
    if (!(error instanceof EngineError && error.status === 409)) throw error
    const reach = await api.hosts({
      connector: input.connector,
      config: hostSettings(configFields, input.config),
    })
    return { status: 'unconfirmed', hosts: typedHostsOf(reach) }
  }
}

export interface SourceStreamsDraft {
  connector: FormConnector
  config: Record<string, unknown>
  confirmedHosts: string[]
  source: string | undefined
  enabled?: boolean
}

export interface SourceStreamsResult {
  load: StreamsLoad | null
  retry: () => void
}

function resolveStreamsLoad(
  active: boolean,
  ready: boolean,
  loading: boolean,
  error: Error | null,
  data: StreamsLoad | undefined,
): StreamsLoad | null {
  if (!active) return null
  if (!ready) return { status: 'locked' }
  if (loading) return { status: 'loading' }
  if (error) return { status: 'failed', message: error.message }
  return data ?? { status: 'loading' }
}

export function useSourceStreams({
  connector,
  config,
  confirmedHosts,
  source,
  enabled = true,
}: SourceStreamsDraft): SourceStreamsResult {
  const active = enabled && connector.hasStreamTemplates
  const { settled, settling } = useDebouncedValue(config, SETTLE_MS)
  const input: DraftInput = {
    connector: connector.id,
    config: settled,
    confirmedHosts,
    source,
  }
  const ready = active && (source !== undefined || streamsReadyForDiscovery(connector.configFields, settled))
  const listed = useQuery({
    queryKey: queryKeys.sourceStreams.of(input),
    queryFn: () => discoverStreams(input, connector.configFields),
    enabled: ready,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const retry = () => {
    void listed.refetch()
  }
  const loading = settling || listed.isPending || listed.isFetching
  return { load: resolveStreamsLoad(active, ready, loading, listed.error, listed.data), retry }
}
