import { Panel } from '~/components/ui/panel'
import { useCauseNames, useKeptValueChanges } from '~/features/value-changes/use-turn-value-changes'
import { ValueChangesList } from '~/features/value-changes/value-changes-list'
import type { HistoryEntry } from '~/lib/engine'

export function EntryValueChanges({
  entry,
  onOpenDashboard,
}: {
  entry: HistoryEntry
  onOpenDashboard: (id: string) => void
}) {
  const changes = useKeptValueChanges(entry.turnId ?? undefined)
  const names = useCauseNames()
  if (!changes) return null
  return (
    <Panel role="region" aria-label="Value changes">
      <ValueChangesList flush changes={changes} names={names} onOpenDashboard={onOpenDashboard} />
    </Panel>
  )
}
