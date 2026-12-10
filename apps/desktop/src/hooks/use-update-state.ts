import { useSyncExternalStore } from 'react'
import { createUpdateStore } from '~/hooks/update-store'
import { desktop } from '~/lib/desktop'

const updates = createUpdateStore(desktop)

export function useUpdateState() {
  return useSyncExternalStore(updates.subscribe, updates.read)
}
