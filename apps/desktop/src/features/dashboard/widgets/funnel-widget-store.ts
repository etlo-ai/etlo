import { createStore } from '~/lib/store'

export interface FunnelHover {
  index: number
  anchorXPx: number
  anchorYPx: number
}

function isSameHover(before: FunnelHover | null, after: FunnelHover | null) {
  if (before === after) return true
  if (before === null || after === null) return false
  return (
    before.index === after.index &&
    before.anchorXPx === after.anchorXPx &&
    before.anchorYPx === after.anchorYPx
  )
}

export function createFunnelWidgetStore() {
  return createStore(
    null as FunnelHover | null,
    (read, publish) => ({
      hover: (next: FunnelHover) => publish(next),
      leave: (index?: number) => {
        if (index !== undefined && read()?.index !== index) return
        publish(null)
      },
    }),
    isSameHover,
  )
}
