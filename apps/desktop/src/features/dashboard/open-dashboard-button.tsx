import { useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'

export function OpenDashboardButton({
  dashboardId,
  onOpenDashboard,
  variant = 'link',
  label = 'Open',
}: {
  dashboardId: string
  onOpenDashboard: (id: string) => void
  variant?: 'link' | 'outline'
  label?: string
}) {
  const queryClient = useQueryClient()
  const prefetch = () => prefetchDashboard(queryClient, dashboardId)
  return (
    <Button
      variant={variant}
      size={variant === 'link' ? 'inline' : 'xs'}
      className={variant === 'link' ? undefined : 'shrink-0'}
      onClick={() => onOpenDashboard(dashboardId)}
      onPointerEnter={prefetch}
      onFocus={prefetch}
    >
      {label}
    </Button>
  )
}
