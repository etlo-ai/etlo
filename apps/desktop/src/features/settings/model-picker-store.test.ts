import { expect, test } from 'bun:test'
import { canSubmitCustomModel, createModelPicker, CUSTOM_MODEL } from '~/features/settings/model-picker-store'

test('starts on the listed model and reports picking another listed model directly', () => {
  const picker = createModelPicker()
  const chosen: string[] = []

  expect(picker.getSnapshot()).toEqual({ kind: 'listed' })
  expect(canSubmitCustomModel(picker.getSnapshot())).toBe(false)

  picker.choose('claude-sonnet-4-6', (model) => void chosen.push(model))

  expect(picker.getSnapshot()).toEqual({ kind: 'listed' })
  expect(chosen).toEqual(['claude-sonnet-4-6'])
})

test('picking Custom opens an empty draft without reporting a model change', () => {
  const picker = createModelPicker()
  const chosen: string[] = []

  picker.choose(CUSTOM_MODEL, (model) => void chosen.push(model))

  expect(picker.getSnapshot()).toEqual({ kind: 'custom', draft: '' })
  expect(canSubmitCustomModel(picker.getSnapshot())).toBe(false)
  expect(chosen).toEqual([])
})

test('editing a custom draft enables submit and trims it on submit, then returns to listed', () => {
  const picker = createModelPicker()
  const chosen: string[] = []

  picker.choose(CUSTOM_MODEL, (model) => void chosen.push(model))
  picker.editDraft('   ')
  expect(canSubmitCustomModel(picker.getSnapshot())).toBe(false)
  picker.submitCustom((model) => void chosen.push(model))
  expect(chosen).toEqual([])
  expect(picker.getSnapshot()).toEqual({ kind: 'custom', draft: '   ' })

  picker.editDraft('  claude-custom-1  ')
  expect(canSubmitCustomModel(picker.getSnapshot())).toBe(true)
  picker.submitCustom((model) => void chosen.push(model))

  expect(chosen).toEqual(['claude-custom-1'])
  expect(picker.getSnapshot()).toEqual({ kind: 'listed' })
})

test('picking a listed model while editing a custom draft closes the draft and reports the picked model', () => {
  const picker = createModelPicker()
  const chosen: string[] = []

  picker.choose(CUSTOM_MODEL, (model) => void chosen.push(model))
  picker.editDraft('partial')
  picker.choose('claude-opus-4-6', (model) => void chosen.push(model))

  expect(picker.getSnapshot()).toEqual({ kind: 'listed' })
  expect(chosen).toEqual(['claude-opus-4-6'])
})

test('re-picking Custom while already typing keeps the draft intact', () => {
  const picker = createModelPicker()
  let notified = 0
  picker.choose(CUSTOM_MODEL, () => {})
  picker.editDraft('my-model')
  picker.subscribe(() => {
    notified++
  })

  picker.choose(CUSTOM_MODEL, () => {})

  expect(picker.getSnapshot()).toEqual({ kind: 'custom', draft: 'my-model' })
  expect(notified).toBe(0)
})
