import { CircleArrowDownIcon, CircleFadingArrowUpIcon } from 'lucide-react'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { useUpdateState } from '~/hooks/use-update-state'
import { desktop } from '~/lib/desktop'

export function UpdateButton() {
  const state = useUpdateState()
  if (state.status !== 'downloading' && state.status !== 'ready' && state.status !== 'failed') return null

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        {state.status === 'downloading' ? (
          <SidebarMenuButton variant="outline" size="raised" aria-disabled tooltip="Downloading update…">
            <CircleArrowDownIcon />
            <span>Downloading update… {state.percent}%</span>
          </SidebarMenuButton>
        ) : (
          <SidebarMenuButton
            variant="outline"
            size="raised"
            tooltip={
              state.status === 'failed'
                ? `Couldn't install ${state.version} automatically. Download it and drag it into Applications.`
                : `Restart to update to ${state.version}`
            }
            onClick={() => desktop?.installUpdate()}
          >
            <CircleFadingArrowUpIcon className="text-info-foreground" />
            <span>{state.status === 'failed' ? 'Download update' : 'Restart to update'}</span>
          </SidebarMenuButton>
        )}
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
