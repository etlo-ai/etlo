import type { ReactNode } from 'react'
import { Shortcut } from '~/components/shortcut'
import { Redo2Icon, Undo2Icon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Separator } from '~/components/ui/separator'
import { AddMenu } from '~/features/dashboard-editor/canvas/add-menu'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'

export function EditorToolbar({ editor }: { editor: DashboardEditor }) {
  const { preview } = editor
  return (
    <>
      <ToolbarButton
        label="Undo"
        shortcut="Mod-Z"
        disabled={!editor.canUndo || editor.busy}
        onClick={editor.undo}
      >
        <Undo2Icon />
      </ToolbarButton>
      <ToolbarButton
        label="Redo"
        shortcut="Shift-Mod-Z"
        disabled={!editor.canRedo || editor.busy}
        onClick={editor.redo}
      >
        <Redo2Icon />
      </ToolbarButton>
      {!preview && <AddMenu editor={editor} />}
      <Button
        variant={preview ? 'secondary' : 'ghost'}
        aria-pressed={preview}
        onClick={() => editor.setPreview(!preview)}
      >
        {preview ? 'Exit preview' : 'Preview'}
      </Button>
      <Separator orientation="vertical" className="mx-1 h-5" />
      <Button variant="ghost" disabled={editor.busy} onClick={editor.discard}>
        Discard
      </Button>
      <Button pending={editor.saving} disabled={editor.busy} onClick={editor.done}>
        Done
      </Button>
    </>
  )
}

function ToolbarButton({
  label,
  shortcut,
  children,
  ...props
}: { label: string; shortcut: string; children: ReactNode } & Pick<
  Parameters<typeof Button>[0],
  'disabled' | 'onClick'
>) {
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      tooltip={
        <>
          {label}
          <Shortcut keys={shortcut} />
        </>
      }
      {...props}
    >
      {children}
    </Button>
  )
}
