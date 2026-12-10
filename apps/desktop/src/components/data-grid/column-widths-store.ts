import {
  byColumn,
  EMPTY_WIDTHS,
  resizedWidthsReducer,
  sizingReported,
  type Widths,
} from '~/components/data-grid/column-widths-reducer'
import { measureOnResize } from '~/hooks/use-element-width'
import { createStore } from '~/lib/store'

export type ResizedWidthsBySignature = ReadonlyMap<string, Widths>

export function resizedWidthsFor(state: ResizedWidthsBySignature, signature: string): Widths {
  return state.get(signature) ?? EMPTY_WIDTHS
}

export function createColumnWidthsStore() {
  const fittedBySignature = new Map<string, Widths>()
  return createStore<
    ResizedWidthsBySignature,
    {
      fitFor: (signature: string, hasRows: boolean, measure: () => Widths) => Widths | undefined
      reportSizing: (
        signature: string,
        columns: string[],
        update: Widths | ((widths: Widths) => Widths),
      ) => void
    }
  >(new Map(), (read, publish) => ({
    fitFor: (signature, hasRows, measure) => {
      const cached = fittedBySignature.get(signature)
      if (cached !== undefined) return cached
      if (!hasRows) return undefined
      const measured = byColumn(Object.entries(measure()))
      fittedBySignature.set(signature, measured)
      return measured
    },
    reportSizing: (signature, columns, update) => {
      const state = read()
      const current = resizedWidthsFor(state, signature)
      const events = sizingReported(current, columns, update)
      if (events.length === 0) return
      const next = events.reduce(resizedWidthsReducer, current)
      if (next === current) return
      const updated = new Map(state)
      if (Object.keys(next).length === 0) updated.delete(signature)
      else updated.set(signature, next)
      publish(updated)
    },
  }))
}

export const columnWidthsStore = createColumnWidthsStore()

export interface ScrollerElement {
  parentElement: (Element & { clientWidth: number }) | null
}

export function createScrollerWidthStore(
  observe: (node: Element, measure: () => void) => () => void = measureOnResize,
) {
  return createStore(0, (_read, publish) => ({
    attach: (table: ScrollerElement | null) => {
      const scroller = table?.parentElement
      if (!scroller) return
      return observe(scroller, () => publish(scroller.clientWidth))
    },
  }))
}
