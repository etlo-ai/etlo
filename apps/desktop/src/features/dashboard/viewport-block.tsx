import { memo, type ReactNode } from 'react'
import type { BlockVisibilityStore } from '~/features/dashboard/viewport-priority'
import { useStore } from '~/lib/effect-store'

interface ViewportBlockProps {
  visibility: BlockVisibilityStore
  immediate: boolean
  children: ReactNode
}

// oxlint-disable-next-line etlo/no-manual-memo -- skips reconciling off-screen widgets on filter/data updates until scrolled back into the viewport lookahead
const FrozenOffscreen = memo(
  function FrozenOffscreen({ children }: { frozen: boolean; immediate: boolean; children: ReactNode }) {
    return children
  },
  (prev, next) => next.frozen && prev.immediate === next.immediate,
)

export function ViewportBlock({ visibility, immediate, children }: ViewportBlockProps) {
  const { visible, everVisible } = useStore(visibility)
  if (!immediate && !everVisible) return null
  return (
    <FrozenOffscreen frozen={!immediate && !visible} immediate={immediate}>
      {children}
    </FrozenOffscreen>
  )
}
