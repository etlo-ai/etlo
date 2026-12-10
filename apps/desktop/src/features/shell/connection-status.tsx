import { UnplugIcon } from 'lucide-react'
import { Shortcut } from '~/components/shortcut'
import { StatusDot } from '~/components/status-dot'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { disconnect, embedded, machineName } from '~/lib/desktop'

export function ConnectionStatus() {
  if (!embedded) return null
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                variant="outline"
                size="raised"
                aria-label={`Connection to ${location.host}`}
              />
            }
          >
            <span className="flex size-3.5 shrink-0 items-center justify-center">
              <StatusDot tone="ok" />
            </span>
            <span>Connected to {machineName(location.hostname)}</span>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={8} size="lg" className="w-56">
            <p className="text-muted-foreground px-3 py-1.5 font-mono text-xs break-all">{location.host}</p>
            <DropdownMenuItem onClick={disconnect}>
              <UnplugIcon />
              Disconnect
              <Shortcut keys="Shift-Mod-D" variant="text" />
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
