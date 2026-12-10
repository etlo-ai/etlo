import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { createStore } from '~/lib/store'

export type WidgetPickState =
  | { kind: 'idle' }
  | { kind: 'open'; pick: ChartPick }
  | { kind: 'closing'; pick: ChartPick }

const IDLE: WidgetPickState = { kind: 'idle' }

export const shownWidgetPick = (state: WidgetPickState): ChartPick | undefined =>
  state.kind === 'idle' ? undefined : state.pick

export function createWidgetPickStore() {
  let directModifier = false
  return createStore<
    WidgetPickState,
    {
      pick: (next: ChartPick) => void
      clear: () => void
      finishClose: () => void
      noteClickModifier: (direct: boolean) => void
      consumeDirect: (next: ChartPick) => boolean
    }
  >(IDLE, (read, publish) => ({
    pick: (next: ChartPick) => {
      const current = read()
      if (current.kind === 'open' && current.pick === next) return
      publish({ kind: 'open', pick: next })
    },
    clear: () => {
      const current = read()
      if (current.kind !== 'open') return
      publish({ kind: 'closing', pick: current.pick })
    },
    finishClose: () => {
      if (read().kind !== 'closing') return
      publish(IDLE)
    },
    noteClickModifier: (direct: boolean) => {
      directModifier = direct
      if (direct) {
        queueMicrotask(() => {
          directModifier = false
        })
      }
    },
    consumeDirect: (next: ChartPick) => {
      const direct = next.direct ?? directModifier
      directModifier = false
      return direct
    },
  }))
}
