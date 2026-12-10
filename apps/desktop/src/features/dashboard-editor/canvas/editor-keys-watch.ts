import { blockAction } from '~/features/dashboard-editor/canvas/block-keys'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'

export interface EditorKeyPress {
  key: string
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
}

export type EditorKeyCommand =
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'exit-preview' }
  | { type: 'clear-selection' }
  | { type: 'duplicate-block'; id: string }
  | { type: 'remove-block'; id: string }

function blockKeyCommand(press: EditorKeyPress, block: string): EditorKeyCommand | undefined {
  const action = blockAction(press)
  if (action === 'duplicate') return { type: 'duplicate-block', id: block }
  if (action === 'delete') return { type: 'remove-block', id: block }
  return undefined
}

export function editorKeyCommand(
  press: EditorKeyPress,
  selection: Selection,
  preview: boolean,
): EditorKeyCommand | undefined {
  const mod = press.metaKey || press.ctrlKey
  if (mod && press.key.toLowerCase() === 'z') {
    return press.shiftKey ? { type: 'redo' } : { type: 'undo' }
  }
  if (press.key === 'Escape') {
    return preview ? { type: 'exit-preview' } : { type: 'clear-selection' }
  }
  if (preview || selection.kind !== 'block') return undefined
  return blockKeyCommand(press, selection.id)
}
