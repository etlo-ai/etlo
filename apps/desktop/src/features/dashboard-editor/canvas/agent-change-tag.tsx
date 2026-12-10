import { AgentIcon } from '~/components/agent-icon'
import { Button } from '~/components/ui/button'
import { POPUP_SURFACE } from '~/components/ui/surface'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { cn } from '~/lib/cn'

export function AgentChangeTag({ editor }: { editor: DashboardEditor }) {
  return (
    <div
      data-editor-chrome=""
      data-agent-change-tag=""
      className={cn(
        POPUP_SURFACE,
        'text-info-foreground ring-info/30 absolute -top-3.5 right-3 z-(--z-popup) flex h-7 items-center gap-1.5 rounded-full pr-1 pl-2 text-xs font-medium whitespace-nowrap',
      )}
    >
      <AgentIcon className="size-3.5" />
      Changed by agent
      <span aria-hidden className="bg-info/30 mx-0.5 h-3 w-px" />
      <Button variant="ghost" size="xs" onClick={editor.undoAgent}>
        Undo
      </Button>
      <Button variant="secondary" size="xs" onClick={editor.keepAgent}>
        Keep
      </Button>
    </div>
  )
}
