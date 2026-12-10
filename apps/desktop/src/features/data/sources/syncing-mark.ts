import type { LiveProgress } from '~/hooks/use-sync-progress'
import { formatValue } from '~/lib/format'

interface SyncingMark {
  mark: string
  title: string
}

type PartitionProgress = NonNullable<LiveProgress['partition']>

export function syncingMarkOf({ number, total, kind }: PartitionProgress): SyncingMark {
  const [at, of] = [formatValue(number), formatValue(total)]
  if (kind === 'part') return { mark: `${at} of ~${of}`, title: `Reading part ${at} of about ${of}` }
  return { mark: `${at} of ${of}`, title: `Reading partition ${at} of ${of}` }
}
