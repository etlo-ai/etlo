import { useQuery } from '@tanstack/react-query'
import { useSeen } from '~/components/connector-icon'
import { ConnectorLogo } from '~/components/connector-logo'
import { iconSrc } from '~/lib/connector-display'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

export function CommunityIcon({ id, size, className }: { id: string; size?: number; className?: string }) {
  const { ref, seen } = useSeen()
  const icon = useQuery({
    queryKey: queryKeys.community.icon(id),
    queryFn: () => client.community.icon(id),
    enabled: seen,
  })
  return (
    <ConnectorLogo
      ref={ref}
      id={id}
      src={iconSrc(icon.data?.svg ?? null)}
      size={size}
      className={className}
    />
  )
}
