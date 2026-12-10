import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { LIVE_VALUE_NODE } from '~/features/dashboard/text/live-value-node'
import {
  BRACES_LENGTH,
  insertionRange,
  opensPicker,
  type LiveValuePickerOpenedBy,
} from '~/features/dashboard/text/live-value-picker-reducer'

const pickerAsked = new PluginKey('liveValuePickerAsked')

const LEAF_TEXT = '￼'

export function textBeforeCursor(state: EditorState, length = BRACES_LENGTH) {
  const { $from } = state.selection
  return $from.parent.textBetween(
    Math.max(0, $from.parentOffset - length),
    $from.parentOffset,
    undefined,
    LEAF_TEXT,
  )
}

function inCode(state: EditorState) {
  const { $from } = state.selection
  if ($from.parent.type.spec.code) return true
  const marks = state.storedMarks ?? $from.marks()
  return marks.some((mark) => mark.type.spec.code)
}

export const askLiveValuePicker = (editor: Editor, by: LiveValuePickerOpenedBy) =>
  editor.view.dispatch(editor.state.tr.setMeta(pickerAsked, by))

export function liveValuePickerAsked(transaction: Transaction): LiveValuePickerOpenedBy | null {
  const by: unknown = transaction.getMeta(pickerAsked)
  return by === 'braces' || by === 'toolbar' ? by : null
}

export const LiveValueBraces = Extension.create({
  name: 'liveValueBraces',
  addProseMirrorPlugins: () => [
    new Plugin({
      props: {
        handleTextInput: (view, from, to, text) => {
          if (!opensPicker(textBeforeCursor(view.state, 1 + BRACES_LENGTH), text) || inCode(view.state)) {
            return false
          }
          view.dispatch(view.state.tr.insertText(text, from, to).setMeta(pickerAsked, 'braces'))
          return true
        },
      },
    }),
  ],
})

export function insertLiveValue(editor: Editor, by: LiveValuePickerOpenedBy, source: string) {
  const range = insertionRange(by, editor.state.selection, textBeforeCursor(editor.state))
  return editor.chain().focus().insertContentAt(range, { type: LIVE_VALUE_NODE, attrs: { source } }).run()
}
