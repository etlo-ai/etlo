import { useQueryClient } from '@tanstack/react-query'
import { bootScreenStore } from '~/features/shell/boot-screen-store'
import { entranceShows, firstLoadDone } from '~/features/shell/first-showing-reducer'
import { dashboardSettled, firstShowingStore } from '~/features/shell/first-showing-store'
import { useMount, useStore } from '~/lib/effect-store'
import type { Overview } from '~/lib/engine'

export function LoadingScreen() {
  useMount(() => {
    bootScreenStore.hold()
    return () => bootScreenStore.release()
  })
  return null
}

export function useBootHandOff() {
  useMount(() => {
    bootScreenStore.handOff()
  })
}

export function useFirstShowing(overview: Overview | undefined, agentReady: boolean) {
  const queryClient = useQueryClient()
  useMount(() => firstShowingStore.watchQueryClient(queryClient))
  const state = useStore(firstShowingStore)
  const bootFaded = useStore(bootScreenStore)
  const readiness = {
    workspaceReady: overview !== undefined,
    agentReady,
    dashboardReady: dashboardSettled(queryClient, overview, firstShowingStore.initialDashboard()),
  }
  return {
    loaded: firstLoadDone(state, readiness),
    entering: entranceShows(state, readiness, bootFaded),
  }
}
