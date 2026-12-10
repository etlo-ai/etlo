import { createStore } from '~/lib/store'

export const CUSTOM_MODEL = '__custom__'

export type ModelPickerState = { kind: 'listed' } | { kind: 'custom'; draft: string }

const LISTED: ModelPickerState = { kind: 'listed' }

export const canSubmitCustomModel = (state: ModelPickerState) =>
  state.kind === 'custom' && state.draft.trim() !== ''

export function createModelPicker() {
  return createStore<
    ModelPickerState,
    {
      choose: (value: string, onSelect: (model: string) => void) => void
      editDraft: (draft: string) => void
      submitCustom: (onSelect: (model: string) => void) => void
    }
  >(LISTED, (read, publish) => ({
    choose: (value, onSelect) => {
      if (value === CUSTOM_MODEL) {
        if (read().kind !== 'custom') publish({ kind: 'custom', draft: '' })
        return
      }
      publish(LISTED)
      onSelect(value)
    },
    editDraft: (draft) => {
      const current = read()
      if (current.kind !== 'custom' || current.draft === draft) return
      publish({ kind: 'custom', draft })
    },
    submitCustom: (onSelect) => {
      const current = read()
      if (current.kind !== 'custom') return
      const trimmed = current.draft.trim()
      if (!trimmed) return
      onSelect(trimmed)
      publish(LISTED)
    },
  }))
}
