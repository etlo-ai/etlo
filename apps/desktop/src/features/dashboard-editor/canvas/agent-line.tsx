import { AgentIcon } from '~/components/agent-icon'
import { PilcrowIcon, XIcon } from 'lucide-react'
import { DashboardIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { blockTitle, isWidget } from '~/features/dashboard/blocks'
import { useLiveValueDashboard } from '~/features/dashboard/text/live-value-context'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import type { AgentMark } from '~/features/dashboard-editor/draft/draft'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { WIDGET_TYPE } from '~/features/dashboard-editor/settings/widget-types'
import { reportToShell } from '~/features/shell/shell'
import type { DashboardDef } from '~/lib/engine'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'

interface EditorAgentLineProps {
  editor: DashboardEditor
  selection: Selection
}

export function EditorAgentLine({ editor, selection }: EditorAgentLineProps) {
  const liveValues = useLiveValueDashboard()
  const { definition, agentChange } = editor
  const block =
    selection.kind === 'block'
      ? definition?.blocks.find((candidate) => candidate.id === selection.id)
      : undefined
  return (
    <div className="flex flex-col gap-2 px-3 pt-3">
      {agentChange && (
        <Alert variant="info">
          <AgentIcon />
          <AlertDescription className="truncate">{changeSummary(agentChange, definition)}</AlertDescription>
          <AlertAction>
            <Button variant="ghost" size="sm" onClick={editor.undoAgent}>
              Undo
            </Button>
            <Button variant="outline" size="sm" onClick={editor.keepAgent}>
              Keep
            </Button>
          </AlertAction>
        </Alert>
      )}
      <div className="flex h-6 min-w-0 items-center gap-1">
        {block ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              className="min-w-0 shrink"
              aria-label={`Settings of ${blockTitle(block, liveValues)}`}
              onClick={() => reportToShell({ type: 'tab-picked', tab: 'settings' })}
            >
              {isWidget(block) ? <BlockTypeIcon type={block.type} /> : <PilcrowIcon />}
              <span className="truncate">{blockTitle(block, liveValues)}</span>
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Talk about the whole dashboard"
              tooltip="Talk about the whole dashboard"
              onClick={() => editor.select({ kind: 'dashboard' })}
            >
              <XIcon />
            </Button>
          </>
        ) : (
          <span className="text-muted-foreground border-border flex h-6 max-w-full items-center gap-1.5 rounded-md border px-2 text-xs [&_svg]:size-3.5 [&_svg]:shrink-0">
            <DashboardIcon />
            <span className="truncate">{definition?.title}</span>
          </span>
        )}
      </div>
    </div>
  )
}

function BlockTypeIcon({ type }: { type: keyof typeof WIDGET_TYPE }) {
  const { Icon } = WIDGET_TYPE[type]
  return <Icon />
}

function changeSummary(mark: AgentMark, definition: DashboardDef | undefined) {
  const labels = mark.filters.map(
    (id) => definition?.filters?.find((filter) => filter.id === id)?.label ?? id,
  )
  const parts: string[] = []
  if (mark.blocks.length === 1) parts.push('a block')
  else if (mark.blocks.length > 1) parts.push(`${mark.blocks.length} blocks`)
  if (labels.length === 1) parts.push(`the ${labels[0]} filter`)
  else if (labels.length > 1) parts.push(`the ${labels.slice(0, -1).join(', ')} and ${labels.at(-1)} filters`)
  if (parts.length === 0) return 'Changed the dashboard'
  return `Changed ${parts.join(' and ')}`
}
