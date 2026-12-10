import { describe, expect, test } from 'bun:test'
import {
  canSaveProjectContext,
  createProjectContextEditor,
  formatContextBytes,
  isOverProjectContextLimit,
  MAX_PROJECT_CONTEXT_BYTES,
  savedProjectContextToastTitle,
  utf8ByteLength,
} from '~/features/data/project-context-store'

describe('project context editor store', () => {
  test('counts UTF-8 bytes accurately and enforces the 8 KB limit', () => {
    expect(MAX_PROJECT_CONTEXT_BYTES).toBe(8192)
    expect(utf8ByteLength('abc')).toBe(3)
    expect(utf8ByteLength('€')).toBe(3)
    expect(isOverProjectContextLimit('a'.repeat(8192))).toBe(false)
    expect(isOverProjectContextLimit('a'.repeat(8193))).toBe(true)
    expect(isOverProjectContextLimit('€'.repeat(2731))).toBe(true)
    expect(formatContextBytes(420)).toBe('420 / 8,192 bytes')
  })

  test('transitions between viewing and editing, tracking dirty state and save eligibility', () => {
    const store = createProjectContextEditor()
    expect(store.getSnapshot()).toEqual({ mode: 'viewing' })
    expect(canSaveProjectContext(store.getSnapshot(), false)).toBe(false)

    store.beginEdit('# Rules\n')
    expect(store.getSnapshot()).toEqual({ mode: 'editing', markdown: '# Rules\n', initial: '# Rules\n' })
    expect(canSaveProjectContext(store.getSnapshot(), false)).toBe(false)

    store.change('# Rules\n- Fiscal year starts Feb 1.\n')
    expect(canSaveProjectContext(store.getSnapshot(), false)).toBe(true)
    expect(canSaveProjectContext(store.getSnapshot(), true)).toBe(false)

    store.change('a'.repeat(8193))
    expect(canSaveProjectContext(store.getSnapshot(), false)).toBe(false)

    store.change('')
    expect(canSaveProjectContext(store.getSnapshot(), false)).toBe(true)

    store.cancel()
    expect(store.getSnapshot()).toEqual({ mode: 'viewing' })

    store.beginEdit('')
    store.change('Updated')
    store.finishSave()
    expect(store.getSnapshot()).toEqual({ mode: 'viewing' })
  })

  test('picks save toast title from resulting project context kind', () => {
    expect(savedProjectContextToastTitle('present')).toBe('Saved project context')
    expect(savedProjectContextToastTitle('missing')).toBe('Cleared project context')
    expect(savedProjectContextToastTitle('problem')).toBe('Cleared project context')
  })
})
