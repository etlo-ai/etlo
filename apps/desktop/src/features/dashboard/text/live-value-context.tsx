import { createContext, useContext, type ReactNode } from 'react'
import type { LiveValueDashboard } from '~/features/dashboard/text/live-value'
import { useLatestReader } from '~/hooks/use-latest-reader'

export const LIVE_VALUE_NODE = 'liveValue'

export const TOOLBAR = '[data-text-toolbar]'

const EMPTY_LIVE_VALUES: LiveValueDashboard = {
  blocks: [],
  results: [],
  currency: undefined,
  filters: [],
  slowReload: false,
}

const LiveValueDashboardContext = createContext<LiveValueDashboard>(EMPTY_LIVE_VALUES)
const LiveValueReaderContext = createContext<() => LiveValueDashboard>(() => EMPTY_LIVE_VALUES)

export function LiveValueDashboardProvider({
  value,
  children,
}: {
  value: LiveValueDashboard
  children: ReactNode
}) {
  const read = useLatestReader(value)
  return (
    <LiveValueReaderContext value={read}>
      <LiveValueDashboardContext value={value}>{children}</LiveValueDashboardContext>
    </LiveValueReaderContext>
  )
}

export function useLiveValueDashboard(): LiveValueDashboard {
  return useContext(LiveValueDashboardContext)
}

export function useReadLiveValueDashboard(): () => LiveValueDashboard {
  return useContext(LiveValueReaderContext)
}
