import { useQuery } from '@tanstack/react-query'
import { typedHostsOf } from '~/features/connectors/typed-hosts'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import { client, EngineError, type DraftInput, type FormConnector } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { connectionTyped, type TablesLoad } from '../tables/table-picker'

const SETTLE_MS = 400

async function listTables(input: DraftInput): Promise<TablesLoad> {
  try {
    return await client.sources.tables(input)
  } catch (error) {
    if (!(error instanceof EngineError && error.status === 409)) throw error
    const reach = await client.sources.hosts({ connector: input.connector, config: input.config })
    return { status: 'unconfirmed', hosts: typedHostsOf(reach) }
  }
}

export interface SourceTablesDraft {
  connector: FormConnector
  typed: Record<string, unknown>
  confirmedHosts: string[]
  acceptedHostKeys: Record<string, string>
  source: string | undefined
}

export function useSourceTables({
  connector,
  typed,
  confirmedHosts,
  acceptedHostKeys,
  source,
}: SourceTablesDraft): TablesLoad {
  const { settled, settling } = useDebouncedValue(typed, SETTLE_MS)
  const input: DraftInput = {
    connector: connector.id,
    config: settled,
    confirmedHosts,
    acceptedHostKeys,
    source,
  }
  const ready = source !== undefined || connectionTyped(connector.configFields, settled)
  const listed = useQuery({
    queryKey: queryKeys.sourceTables(input),
    queryFn: () => listTables(input),
    enabled: ready,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  if (!ready) return { status: 'locked' }
  if (settling || listed.isPending) return { status: 'loading' }
  if (listed.error) return { status: 'failed', message: listed.error.message }
  return listed.data
}
