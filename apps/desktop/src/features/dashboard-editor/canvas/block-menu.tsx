import { EllipsisIcon, Trash2Icon } from 'lucide-react'
import { CopyIcon } from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { blockShortcut } from '~/features/dashboard-editor/canvas/block-keys'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import type { BlockDef } from '~/lib/engine'

export function BlockMenu({ editor, block }: { editor: DashboardEditor; block: BlockDef }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button variant="ghost" size="icon" aria-label="More" tooltip="More" disabled={editor.busy}>
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem onClick={() => editor.duplicateBlock(block.id)}>
          <CopyIcon />
          Duplicate
          <Shortcut keys={blockShortcut('duplicate')} variant="text" />
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={() => editor.removeBlock(block.id)}>
          <Trash2Icon />
          Delete
          <Shortcut keys={blockShortcut('delete')} variant="text" />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
