import { describe, expect, test } from 'bun:test'
import { editorKeyCommand, type EditorKeyPress } from '~/features/dashboard-editor/canvas/editor-keys-watch'

const press = (
  key: string,
  modifiers: Partial<Pick<EditorKeyPress, 'metaKey' | 'ctrlKey' | 'shiftKey'>> = {},
): EditorKeyPress => ({
  key,
  metaKey: modifiers.metaKey ?? false,
  ctrlKey: modifiers.ctrlKey ?? false,
  shiftKey: modifiers.shiftKey ?? false,
})

describe('editorKeyCommand', () => {
  test('maps Mod-Z to undo and Shift-Mod-Z to redo regardless of selection or preview', () => {
    expect(editorKeyCommand(press('z', { metaKey: true }), { kind: 'dashboard' }, false)).toEqual({
      type: 'undo',
    })
    expect(
      editorKeyCommand(press('Z', { ctrlKey: true, shiftKey: true }), { kind: 'dashboard' }, true),
    ).toEqual({
      type: 'redo',
    })
  })

  test('maps Escape to exit-preview while previewing and clear-selection otherwise', () => {
    expect(editorKeyCommand(press('Escape'), { kind: 'block', id: 'won' }, true)).toEqual({
      type: 'exit-preview',
    })
    expect(editorKeyCommand(press('Escape'), { kind: 'block', id: 'won' }, false)).toEqual({
      type: 'clear-selection',
    })
  })

  test('maps duplicate and delete only for a selected block outside preview', () => {
    expect(editorKeyCommand(press('d', { metaKey: true }), { kind: 'block', id: 'won' }, false)).toEqual({
      type: 'duplicate-block',
      id: 'won',
    })
    expect(editorKeyCommand(press('Backspace'), { kind: 'block', id: 'won' }, false)).toEqual({
      type: 'remove-block',
      id: 'won',
    })
    expect(editorKeyCommand(press('Delete'), { kind: 'block', id: 'won' }, true)).toBeUndefined()
    expect(editorKeyCommand(press('Backspace'), { kind: 'dashboard' }, false)).toBeUndefined()
    expect(
      editorKeyCommand(press('d', { metaKey: true }), { kind: 'filter', id: 'owner' }, false),
    ).toBeUndefined()
    expect(editorKeyCommand(press('a'), { kind: 'block', id: 'won' }, false)).toBeUndefined()
  })
})
