import { draftShown, type FilterDraft } from '~/features/dashboard/filters/filter-draft-reducer'
import { createStore } from '~/lib/store'

export type TypedText = FilterDraft<string>

const INITIAL: TypedText = undefined

export function createTypedTextStore() {
  return createStore(INITIAL, (_read, publish) => ({
    type: (text: string, readsAs: string | undefined, value: string) =>
      publish({ entered: text, over: readsAs ?? value }),
    clear: () => publish(undefined),
  }))
}

export function textShown(typed: TypedText, value: string, valueText: string): string {
  return draftShown(typed, value) ?? valueText
}
