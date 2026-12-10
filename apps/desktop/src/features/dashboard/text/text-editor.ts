import { useLayoutEffect, useRef } from 'react'
import { useEditor, type Editor } from '@tiptap/react'
import { Placeholder } from '@tiptap/extensions'
import { PluginKey } from '@tiptap/pm/state'
import { LiveValueBraces } from '~/features/dashboard/text/live-value-insert'
import { liveValueText, type LiveValueDashboard } from '~/features/dashboard/text/live-value'
import { liveValueClipboard } from '~/features/dashboard/text/live-value-clipboard'
import { TOOLBAR } from '~/features/dashboard/text/live-value-context'
import {
  markdownExtensions,
  markdownToDoc,
  textCommit,
  textSchema,
} from '~/features/dashboard/text/text-markdown'
import { TEXT_BLOCK_TYPOGRAPHY } from '~/features/dashboard/text/text-typography'
import { cn } from '~/lib/cn'

export const LINK_SHORTCUT = new PluginKey('linkShortcut')

const EMPTY_HINT = "Text can't be empty; delete the block through the agent."

const extensions = [
  ...markdownExtensions,
  LiveValueBraces,
  Placeholder.configure({ placeholder: EMPTY_HINT }),
]

export interface TextFocusCoords {
  readonly x: number
  readonly y: number
}

interface TextEditorOptions {
  markdown: string
  readLiveValues: () => LiveValueDashboard
  editable: boolean
  autoFocus?: boolean
  focusCoords?: TextFocusCoords | null
  className?: string
  attributes?: Record<string, string>
  onBegin?: () => void
  onCommit?: (markdown: string) => void
}

function canAcceptDeferredFocus(dom: HTMLElement): boolean {
  const active = document.activeElement
  if (!active || active === document.body || active === document.documentElement) return true
  return dom.contains(active)
}

export function useTextEditor({
  markdown,
  readLiveValues,
  editable,
  autoFocus,
  focusCoords,
  className,
  attributes,
  onBegin,
  onCommit,
}: TextEditorOptions) {
  const doc = markdownToDoc(markdown)
  const editor: Editor = useEditor({
    extensions,
    content: doc,
    editable,
    autofocus: false,
    onCreate: ({ editor: created }) => {
      if (!autoFocus || created.isDestroyed || !canAcceptDeferredFocus(created.view.dom)) return
      const hit = focusCoords ? created.view.posAtCoords({ left: focusCoords.x, top: focusCoords.y }) : null
      created.commands.focus(hit ? hit.pos : 'start', { scrollIntoView: false })
    },
    editorProps: {
      ...liveValueClipboard(textSchema, (source) => liveValueText(source, readLiveValues())),
      attributes: { ...attributes, class: cn(TEXT_BLOCK_TYPOGRAPHY, className) },
      handleKeyDown: (_view, event) => {
        if (event.key === 'Escape') {
          revert()
          editor.commands.blur()
          return true
        }
        const mod = event.metaKey || event.ctrlKey
        if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'k') {
          if (editor.state.selection.empty) return false
          editor.view.dispatch(editor.state.tr.setMeta(LINK_SHORTCUT, true))
          return true
        }
        if (event.key !== 'Enter' || !mod) return false
        editor.commands.blur()
        return true
      },
      handleDOMEvents: {
        focus: () => {
          if (editing.current) return false
          editing.current = true
          onBegin?.()
          return false
        },
        blur: (_view, event) => {
          if (event.relatedTarget instanceof Element && event.relatedTarget.closest(TOOLBAR)) return false
          commit()
          return false
        },
      },
    },
  })
  const loaded = useRef(markdown)
  const editing = useRef(false)

  useLayoutEffect(() => {
    if (markdown === loaded.current || editor.isFocused || editor.isDestroyed) return
    setMarkdown(editor, markdown)
    loaded.current = markdown
  }, [editor, markdown])

  // TipTap: useEditor keeps the editor's editable flag when it applies new options, so a change goes through here.
  useLayoutEffect(() => {
    if (!editor.isDestroyed) editor.setEditable(editable, false)
  }, [editor, editable])

  function revert() {
    setMarkdown(editor, markdown)
    loaded.current = markdown
  }

  function commit() {
    editing.current = false
    if (editor.isDestroyed) return
    const decision = textCommit(loaded.current, editor.getJSON())
    if (decision.kind === 'save') {
      onCommit?.(decision.markdown)
      return
    }
    if (decision.kind === 'empty' || loaded.current !== markdown) revert()
  }

  function saved(text: string) {
    loaded.current = text
  }

  return { editor, saved, commit, revert }
}

function setMarkdown(editor: Editor, markdown: string) {
  if (!editor || editor.isDestroyed) return
  editor.commands.setContent(markdownToDoc(markdown), { emitUpdate: false })
}
