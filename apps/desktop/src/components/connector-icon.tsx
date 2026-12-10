import { useQuery } from '@tanstack/react-query'
import { ConnectorLogo } from '~/components/connector-logo'
import { createSeenStore } from '~/components/seen-store'
import { iconSrc } from '~/lib/connector-display'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ConnectorSummary } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function useSeen() {
  const store = useLocalStore(createSeenStore)
  const seen = useStore(store)
  return { ref: store.observe, seen }
}

export function ConnectorIcon({
  connector,
  size,
  className,
}: {
  connector: Pick<ConnectorSummary, 'id' | 'hasIcon'>
  size?: number
  className?: string
}) {
  const { ref, seen } = useSeen()
  const icon = useQuery({
    queryKey: queryKeys.connector.icon(connector.id),
    queryFn: () => client.connectors.icon(connector.id),
    enabled: connector.hasIcon && seen,
  })
  const svg = icon.data?.svg ?? null
  return <ConnectorLogo ref={ref} id={connector.id} src={iconSrc(svg)} size={size} className={className} />
}
