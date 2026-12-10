import { useQueryClient } from '@tanstack/react-query'
import { dashboardReadyInCache, readFilterState } from '~/features/dashboard/dashboard-data'
import { dashboardSwitchShown } from '~/features/dashboard/dashboard-switch-reducer'
import { dashboardSwitchStore, SKELETON_DELAY_MS } from '~/features/dashboard/dashboard-switch-store'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useSelector } from '~/lib/effect-store'

export function useDashboardSwitch(id: string) {
  const queryClient = useQueryClient()
  const ready = dashboardReadyInCache(queryClient, id, readFilterState(id))
  return useSelector(
    dashboardSwitchStore,
    (state) => dashboardSwitchShown(state, id, ready),
    (before, after) =>
      before.shownId === after.shownId &&
      before.switching === after.switching &&
      before.skeletonImmediate === after.skeletonImmediate,
  )
}

export function usePendingDashboardSwitch() {
  return useSelector(dashboardSwitchStore, (state) => (state.kind === 'switching' ? state.pendingId : null))
}

export function useSkeletonDelay(delayMs: number) {
  return useDelayedFlag(true, delayMs)
}

export { dashboardSwitchStore, SKELETON_DELAY_MS }
