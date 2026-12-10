import type { MouseEvent, ReactNode } from 'react'
import { AgentChangeTag } from '~/features/dashboard-editor/canvas/agent-change-tag'
import { clickSelectsBlock } from '~/features/dashboard-editor/canvas/block-click'
import { BlockToolbar } from '~/features/dashboard-editor/canvas/block-toolbar'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { useSelector } from '~/lib/effect-store'
import type { BlockDef, WidgetData } from '~/lib/engine'
import { createStore, type ReadableStore } from '~/lib/store'
import { cn } from '~/lib/cn'

const NO_SELECTION_STORE: ReadableStore<Selection> = createStore(
  { kind: 'dashboard' } as Selection,
  () => ({}),
)

interface EditorBlockProps {
  editor: DashboardEditor | undefined
  block: BlockDef
  children: ReactNode
}

function blockFrame(selected: boolean, changed: boolean) {
  if (selected) return 'selected'
  return changed ? 'agent' : 'idle'
}

function selectBlockOnClick(event: MouseEvent<HTMLDivElement>, editor: DashboardEditor, blockId: string) {
  // React: a click in a portal (a tooltip, the toolbar's menus) reaches this handler through the React tree, so only the block's own DOM counts.
  if (!event.currentTarget.contains(event.target as Node)) return
  if (!clickSelectsBlock(event.target as Element)) return
  event.stopPropagation()
  editor.select({ kind: 'block', id: blockId })
}

function EditorBlockOverlays({
  editor,
  block,
  selected,
  changed,
}: {
  editor: DashboardEditor
  block: BlockDef
  selected: boolean
  changed: boolean
}) {
  return (
    <>
      {selected && <BlockToolbar editor={editor} block={block} />}
      {changed && <AgentChangeTag editor={editor} />}
    </>
  )
}

function editorDivProps(
  editor: DashboardEditor | undefined,
  blockId: string,
  selected: boolean,
  changed: boolean,
) {
  if (!editor) return undefined
  return {
    'data-editor-block': blockId,
    'data-editor-frame': blockFrame(selected, changed),
    onClickCapture: (event: MouseEvent<HTMLDivElement>) => selectBlockOnClick(event, editor, blockId),
  }
}

// React: the view renders this same element around a block in both modes, so entering the editor remounts no chart.
export function EditorBlock({ editor, block, children }: EditorBlockProps) {
  const selected = useSelector(
    editor ? editor.selectionStore : NO_SELECTION_STORE,
    (selection) => selection.kind === 'block' && selection.id === block.id,
  )
  const isSelected = editor !== undefined && selected
  const changed = editor?.agentChange?.blocks.includes(block.id) === true
  return (
    <div
      {...editorDivProps(editor, block.id, isSelected, changed)}
      className={cn('relative h-full', editor && 'cursor-default')}
    >
      {editor && (
        <EditorBlockOverlays editor={editor} block={block} selected={isSelected} changed={changed} />
      )}
      {children}
    </div>
  )
}

export function canvasResult(result: WidgetData | undefined) {
  if (!result?.error || !result.result) return result
  return { ...result, result: null }
}
