import { useQuery } from '@tanstack/react-query'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import { client, type FormConnector, type SourceReach } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import type { ConfigField } from './setup-progress'

const SETTLE_MS = 400

export function hostSettings(fields: ConfigField[], config: Record<string, unknown>) {
  const secrets = new Set(fields.filter((field) => field.type === 'secret').map((field) => field.key))
  return Object.fromEntries(Object.entries(config).filter(([key]) => !secrets.has(key)))
}

export function typedHostsOf(reach: SourceReach | undefined) {
  return reach?.hosts.filter((host) => host.kind === 'typed').map(({ name }) => name) ?? []
}

export function notSavedLine(message: string, { confirming }: { confirming: boolean }) {
  const said = message.replace(/\.+$/, '')
  return `Not saved: ${said}.${confirming ? " The address isn't confirmed yet." : ''}`
}

export function useTypedHosts(
  connector: Pick<FormConnector, 'id' | 'configFields'>,
  config: Record<string, unknown>,
  enabled = true,
) {
  const { settled, settling } = useDebouncedValue(hostSettings(connector.configFields, config), SETTLE_MS)
  const input = { connector: connector.id, config: settled }
  const read = useQuery({
    queryKey: queryKeys.sourceHosts(input),
    queryFn: () => client.sources.hosts(input),
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
  })
  return { hosts: typedHostsOf(read.data), reading: enabled && (settling || read.isFetching) }
}
