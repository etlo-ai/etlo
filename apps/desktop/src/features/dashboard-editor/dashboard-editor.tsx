import { isWidget } from '~/features/dashboard/blocks'
import { goToLiveValueSource } from '~/features/dashboard/text/live-value-go-to'
import { DashboardSettings } from '~/features/dashboard-editor/settings/dashboard-settings'
import { editorKeyCommand, type EditorKeyCommand } from '~/features/dashboard-editor/canvas/editor-keys-watch'
import { EditorToolbar } from '~/features/dashboard-editor/canvas/editor-toolbar'
import { FilterSettings } from '~/features/dashboard-editor/settings/filter-settings'
import { EditorAgentLine } from '~/features/dashboard-editor/canvas/agent-line'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import { editorOpeningStore } from '~/features/dashboard-editor/draft/editor-opening-store'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { PanelHeader } from '~/features/dashboard-editor/settings/settings-section'
import { WidgetSettings } from '~/features/dashboard-editor/settings/widget-settings'
import { EditorColumnComposer, EditorColumnSettings, useEditorColumn } from '~/features/shell/editor-column'
import { HeaderActions } from '~/features/shell/header-actions'
import { useShell } from '~/features/shell/shell'
import { columnHeldBy } from '~/features/shell/shell-reducer'
import { useMount, useStore } from '~/lib/effect-store'
import { useKeymap } from '~/lib/keymap'

export function EditorChrome({
  editor,
  inert = false,
  syncedColors,
}: {
  editor: DashboardEditor
  inert?: boolean
  syncedColors?: ReadonlyMap<string, string>
}) {
  const selection = useStore(editor.selectionStore)
  useEditorColumn(editor.editorId, editor.preview, {
    selected: selection.kind === 'block' ? selection.id : undefined,
    filterValues: editor.filterValues,
  })
  useEditorChrome(editor, inert)
  const claimed = useShell((state) => columnHeldBy(state, editor.editorId))
  const opening = useStore(editorOpeningStore)
  const asked = claimed && opening !== null && opening.dashboardId === editor.definition?.id
  return (
    <>
      {asked && <OpeningRequest editor={editor} />}
      <HeaderActions>
        <div className="flex items-center gap-2" inert={inert}>
          <EditorToolbar editor={editor} />
        </div>
      </HeaderActions>
      <EditorColumnSettings subject={selectionKey(selection)}>
        <div inert={inert}>
          <SettingsPanel editor={editor} selection={selection} syncedColors={syncedColors} />
        </div>
      </EditorColumnSettings>
      <EditorColumnComposer>
        <div inert={inert}>
          <EditorAgentLine editor={editor} selection={selection} />
        </div>
      </EditorColumnComposer>
    </>
  )
}

function OpeningRequest({ editor }: { editor: DashboardEditor }) {
  useMount(() => {
    const opening = editor.definition && editorOpeningStore.take(editor.definition.id)
    if (!opening) return
    const request = { selected: opening.widgetId, filterValues: editor.filterValues }
    editor.askAgent(opening.request, { kind: 'editor', request })
    goToLiveValueSource({ kind: 'widget', id: opening.widgetId }, document)
  })
  return null
}

const selectionKey = (selection: Selection) =>
  selection.kind === 'dashboard' ? 'dashboard' : `${selection.kind}:${selection.id}`

function runEditorCommand(editor: DashboardEditor, command: EditorKeyCommand) {
  switch (command.type) {
    case 'undo':
      editor.undo()
      return
    case 'redo':
      editor.redo()
      return
    case 'exit-preview':
      editor.setPreview(false)
      return
    case 'clear-selection':
      editor.select({ kind: 'dashboard' })
      return
    case 'duplicate-block':
      editor.duplicateBlock(command.id)
      return
    case 'remove-block':
      editor.removeBlock(command.id)
      return
  }
}

function useEditorChrome(editor: DashboardEditor, inert: boolean) {
  useMount(() => () => editor.stopEditing())
  // dnd-kit: its sensors call preventDefault on Escape during a drag, which appKeymap already skips.
  useKeymap(
    'editor',
    (event, context) => {
      if (context.typing || context.popupOpen) return false
      const command = editorKeyCommand(event, editor.selectionStore.getSnapshot(), editor.preview)
      if (!command) return false
      runEditorCommand(editor, command)
      return true
    },
    !inert,
  )
}

function SettingsPanel({
  editor,
  selection,
  syncedColors,
}: {
  editor: DashboardEditor
  selection: Selection
  syncedColors?: ReadonlyMap<string, string>
}) {
  const { definition } = editor
  const block = selection.kind === 'block' ? definition?.blocks.find((b) => b.id === selection.id) : undefined
  const close = () => editor.select({ kind: 'dashboard' })
  if (block && isWidget(block)) {
    return (
      <WidgetSettings
        widget={block}
        data={editor.widgets?.find((result) => result.id === block.id)}
        set={(patch, options) => editor.updateWidget(block.id, patch, options)}
        syncedColors={syncedColors}
        filters={definition?.filters ?? []}
        onClose={close}
        onSelectFilter={(id) => editor.select({ kind: 'filter', id })}
        askAgent={editor.askAgent}
        prefillAgent={editor.prefillAgent}
      />
    )
  }
  if (block) {
    return (
      <PanelHeader eyebrow="Text" onClose={close}>
        <p className="text-muted-foreground text-ui">A text block has no settings yet.</p>
      </PanelHeader>
    )
  }
  if (!definition) return null
  const filter =
    selection.kind === 'filter' ? definition.filters?.find((f) => f.id === selection.id) : undefined
  // React: without the key one FilterSettings serves every filter, its half-confirmed removal and half-typed default carried to the next.
  if (filter) {
    return <FilterSettings key={filter.id} editor={editor} definition={definition} filter={filter} />
  }
  return <DashboardSettings editor={editor} definition={definition} />
}
