import type { ReactNode } from 'react'
import { Status } from '~/components/status'

export type CommunityStanding = 'added' | 'edited' | 'update'

export function CommunityStatus({ standing, title }: { standing: CommunityStanding; title?: ReactNode }) {
  switch (standing) {
    case 'added':
      return <Status tone="ok" label="Added" title={title} />
    case 'edited':
      return <Status tone="idle" label="Edited" title={title} />
    case 'update':
      return <Status tone="info" label="Update available" title={title} />
  }
}
