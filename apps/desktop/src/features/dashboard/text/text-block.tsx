import { memo, useId } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { EditorContent } from '@tiptap/react'
import { BlockHandle, type DragHandle } from '~/features/dashboard/dashboard-document'
import { useReadLiveValueDashboard } from '~/features/dashboard/text/live-value-context'
import { LiveValuePicker } from '~/features/dashboard/text/live-value-picker'
import {
  applySavedDashboard,
  beginEdit,
  carryOutSaveErrorMove,
  editBase,
  saveErrorMove,
  undoToast,
} from '~/features/dashboard/saved-dashboard'
import { useTextEditor, type TextFocusCoords } from '~/features/dashboard/text/text-editor'
import { TEXT_BLOCK_SURFACE } from '~/features/dashboard/text/text-typography'
import { TextToolbar } from '~/features/dashboard/text/text-toolbar'
import { unresolvedNote } from '~/features/dashboard/widgets/unresolved-note'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type TextBlockDef } from '~/lib/engine'
import { createStore } from '~/lib/store'

function createTextChromeStore() {
  return createStore(false, (_read, publish) => ({
    mount: () => publish(true),
  }))
}

interface TextBlockProps {
  dashboardId: string
  block: TextBlockDef
  handle?: DragHandle
  autoFocus?: boolean
  focusCoords?: TextFocusCoords | null
  onEdit?: (markdown: string) => void
}

export const TextBlock = memo(function TextBlock({
  dashboardId,
  block,
  handle,
  autoFocus,
  focusCoords,
  onEdit,
}: TextBlockProps) {
  const queryClient = useQueryClient()
  const hint = useId()
  const readLiveValues = useReadLiveValueDashboard()
  const chromeStore = useLocalStore(createTextChromeStore)
  const chromeMounted = useStore(chromeStore)

  const save = useMutation({
    mutationFn: ({ text, head }: { text: string; head?: string }) =>
      client.editTextBlock(dashboardId, block.id, text, head),
    onSuccess: (result, { text }) => {
      saved(text)
      applySavedDashboard(queryClient, dashboardId, result)
      const note = unresolvedNote(result.dashboard.blocks, result.unresolved)
      undoToast('Text saved', result.commit, 'Text change undone', note)
    },
    onError: (error) => carryOutSaveErrorMove(queryClient, saveErrorMove(error, 'text'), revert),
  })

  const { editor, saved, commit, revert } = useTextEditor({
    markdown: block.markdown,
    readLiveValues,
    editable: !save.isPending,
    autoFocus,
    focusCoords,
    className: TEXT_BLOCK_SURFACE,
    attributes: {
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': 'Text block',
      'aria-describedby': hint,
    },
    onBegin: () => {
      chromeStore.mount()
      if (!onEdit) beginEdit(queryClient, dashboardId)
    },
    onCommit: (text) => {
      if (!onEdit) return save.mutate({ text, head: editBase(queryClient, dashboardId) })
      saved(text)
      onEdit(text)
    },
  })

  return (
    <div className="relative">
      <EditorContent editor={editor} />
      {chromeMounted && (
        <>
          <TextToolbar editor={editor} onLeave={commit} />
          <LiveValuePicker editor={editor} onLeave={commit} />
        </>
      )}
      {handle && <BlockHandle handle={handle} className="inset-auto top-0 right-0 size-10" />}
      <span id={hint} className="sr-only">
        Saves when focus leaves the text. Escape discards the changes.
      </span>
    </div>
  )
})
