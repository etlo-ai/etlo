import { Button } from '~/components/ui/button'
import { Spinner } from '~/components/ui/spinner'
import { useLiveSources } from '~/features/dashboard/dashboard-data'
import { liveSync } from '~/features/data/sources/source-state'
import { useStopSync } from '~/hooks/use-stop-sync'
import { useSyncProgress, type LiveProgress } from '~/hooks/use-sync-progress'
import { client, type DashboardData } from '~/lib/engine'

type DashboardSource = DashboardData['sources'][number]

interface ActiveSync {
  syncingIds: readonly string[]
  reading: boolean
}

function activeSyncOf(
  sources: readonly DashboardSource[],
  progress: Readonly<Record<string, LiveProgress>>,
): ActiveSync {
  const syncingIds: string[] = []
  let reading = false
  for (const source of sources) {
    const sync = liveSync(source, progress[source.id])
    if (sync === null) continue
    syncingIds.push(source.id)
    if (sync === 'syncing') reading = true
  }
  return { syncingIds, reading }
}

function sameActiveSync(before: ActiveSync, after: ActiveSync): boolean {
  return (
    before.reading === after.reading &&
    before.syncingIds.length === after.syncingIds.length &&
    before.syncingIds.every((id, index) => id === after.syncingIds[index])
  )
}

export function SyncButton({
  sources: loaded,
  className,
}: {
  sources: DashboardSource[] | undefined
  className?: string
}) {
  const live = useLiveSources(loaded)
  const loading = live === undefined
  const sources = live ?? []
  const stopSync = useStopSync()
  const { syncingIds, reading } = useSyncProgress((all) => activeSyncOf(sources, all), sameActiveSync)
  const syncingSet = new Set(syncingIds)
  const syncing = sources.filter((source) => syncingSet.has(source.id))

  if (syncing.length > 0) {
    const stopping = stopSync.isPending || syncing.every((source) => source.progress?.stopping)
    return (
      <Button
        variant="secondary"
        pending={stopping}
        className={className}
        onClick={() => stopSync.mutate(syncing.map((source) => source.id))}
      >
        {!stopping && reading && <Spinner data-icon="inline-start" />}
        Stop sync
      </Button>
    )
  }

  return (
    <Button
      variant="secondary"
      disabled={!loading && sources.length === 0}
      className={className}
      onClick={() => sources.forEach((source) => void client.sources.sync(source.id))}
    >
      Sync now
    </Button>
  )
}
