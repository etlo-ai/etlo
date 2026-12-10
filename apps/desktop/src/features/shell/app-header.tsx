import type { ReactNode } from 'react'
import { AgentPanelIcon, ChatContextIcon, SettingsIcon } from '~/components/icons'
import { Shortcut } from '~/components/shortcut'
import { Button } from '~/components/ui/button'
import { SidebarTrigger, useSidebar } from '~/components/ui/sidebar'
import { Toggle } from '~/components/ui/toggle'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { TabBar, type TabBarProps } from '~/features/shell/tab-bar'
import { desktop, embedded } from '~/lib/desktop'
import { cn } from '~/lib/cn'

const trafficLights = Boolean(desktop || embedded)

interface AppHeaderProps {
  tabBar: TabBarProps
  actionsRef?: (element: HTMLDivElement | null) => void
  children?: ReactNode
}

export function AppHeader({ tabBar, actionsRef, children }: AppHeaderProps) {
  const { state, isMobile } = useSidebar()
  const sidebarHidden = isMobile || state === 'collapsed'
  return (
    <header
      data-slot="app-header"
      className={cn(
        'flex h-12 shrink-0 items-center gap-2 pr-1.5 pl-0 transition-[padding] duration-200 ease-linear [-webkit-app-region:drag]',
        sidebarHidden && (trafficLights ? 'pl-30' : 'pl-12'),
      )}
    >
      <div className="flex min-w-0 flex-1">
        <TabBar {...tabBar} />
      </div>
      {actionsRef && (
        <div
          ref={actionsRef}
          className="me-1 flex min-w-0 shrink-0 items-center gap-2 overflow-clip [overflow-clip-margin:4px] [-webkit-app-region:no-drag] empty:hidden"
        />
      )}
      {children && <div className="flex shrink-0 items-center [-webkit-app-region:no-drag]">{children}</div>}
    </header>
  )
}

interface AgentPageActionsProps {
  cardOpen: boolean
  onToggleCard: () => void
  onOpenSettings: () => void
}

interface HeaderToggleProps {
  label: string
  pressed: boolean
  onToggle: () => void
  shortcut?: string
  children: ReactNode
}

function HeaderToggle({ label, pressed, onToggle, shortcut, children }: HeaderToggleProps) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Toggle aria-label={label} pressed={pressed} onPressedChange={onToggle} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {shortcut && <Shortcut keys={shortcut} />}
      </TooltipContent>
    </Tooltip>
  )
}

export function AgentPageActions({ cardOpen, onToggleCard, onOpenSettings }: AgentPageActionsProps) {
  return (
    <div className="flex items-center gap-1">
      <HeaderToggle
        label={cardOpen ? 'Hide chat context' : 'Show chat context'}
        pressed={cardOpen}
        onToggle={onToggleCard}
      >
        <ChatContextIcon />
      </HeaderToggle>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Agent settings"
        tooltip="Agent settings"
        onClick={onOpenSettings}
      >
        <SettingsIcon />
      </Button>
    </div>
  )
}

export function AgentToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <HeaderToggle
      label={open ? 'Hide agent' : 'Show agent'}
      pressed={open}
      onToggle={onToggle}
      shortcut="Mod-J"
    >
      <AgentPanelIcon />
    </HeaderToggle>
  )
}

export function SidebarToggle() {
  return (
    <div
      className={cn(
        'fixed top-0 z-(--z-sticky) flex h-12 items-center [-webkit-app-region:no-drag]',
        trafficLights ? 'left-[80px]' : 'left-2',
      )}
    >
      <SidebarTrigger
        tooltip={
          <>
            Toggle sidebar
            <Shortcut keys="Mod-B" />
          </>
        }
      />
    </div>
  )
}
