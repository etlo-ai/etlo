import type { ReactNode } from 'react'
import { AgentIcon } from '~/components/agent-icon'
import { PageHeader, PageHeaderLeading, PageHeaderTitle } from '~/components/ui/page-header'
import { SidebarPane } from '~/components/ui/sidebar-pane'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import type { PanelWidth } from '~/features/chat/use-panel-width'
import { reportToShell } from '~/features/shell/shell'
import type { EditorColumnTab } from '~/features/shell/shell-reducer'
import { cn } from '~/lib/cn'

export function DockedPanelChrome({
  beside,
  panelWidth,
  editorTab,
}: {
  beside: boolean
  panelWidth: PanelWidth
  editorTab: EditorColumnTab | undefined
}) {
  const { width, dragging, handleProps } = panelWidth
  return (
    <>
      {beside && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize agent panel"
          aria-valuenow={width}
          data-dragging={dragging || undefined}
          className="hover:after:bg-ring data-dragging:after:bg-ring absolute inset-y-0 -left-1 z-(--z-popup) w-2 cursor-col-resize touch-none after:absolute after:inset-y-0 after:left-1/2 after:w-0.5 after:-translate-x-1/2 after:transition-colors"
          {...handleProps}
        />
      )}
      <PageHeader className={cn('shrink-0', beside && 'border-b-0')}>
        {editorTab ? (
          <EditorTabs tab={editorTab} />
        ) : (
          <PageHeaderLeading>
            <AgentIcon className="size-3.5" />
            <PageHeaderTitle>Agent</PageHeaderTitle>
          </PageHeaderLeading>
        )}
      </PageHeader>
    </>
  )
}

export function PanelBody({ paned, children }: { paned: boolean; children: ReactNode }) {
  return paned ? <SidebarPane>{children}</SidebarPane> : children
}

function EditorTabs({ tab }: { tab: EditorColumnTab }) {
  return (
    <Tabs
      value={tab}
      onValueChange={(value) => {
        if (value) reportToShell({ type: 'tab-picked', tab: value as EditorColumnTab })
      }}
    >
      <TabsList variant="bar">
        <TabsTrigger value="settings">Settings</TabsTrigger>
        <TabsTrigger value="agent">
          <AgentIcon />
          Agent
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}
