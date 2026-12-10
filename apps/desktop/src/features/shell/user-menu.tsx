import { skipToken, useQuery } from '@tanstack/react-query'
import { LogOutIcon, UnplugIcon } from 'lucide-react'
import {
  AppearanceIcon,
  HelpIcon,
  InfoIcon,
  SettingsIcon,
  StyleIcon,
  WorkspaceIcon,
} from '~/components/icons'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { Shortcut } from '~/components/shortcut'
import { ThemePreview } from '~/components/theme-preview'
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '~/components/ui/sidebar'
import { toast } from '~/components/ui/toast'
import { ROLE_LABELS, served, useMe, useSignOut, useVersion, useWorkspaceName } from '~/lib/auth'
import { desktop, disconnect, embedded } from '~/lib/desktop'
import { queryKeys } from '~/lib/query-keys'
import type { Appearance } from '~shared/appearance'
import { themeDisplayName, themeOptions } from '~shared/theme-choices'
import {
  APPEARANCE_OPTIONS,
  setAppearance,
  setTheme,
  useAppearance,
  useDrawnAppearance,
  useKeptThemes,
  useThemeChoices,
  useThemes,
} from '~/lib/use-appearance'
import { version as appVersion } from '../../../package.json'

function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const first = words[0]
  if (!first) return '?'
  const last = words.at(-1)
  const letters = words.length === 1 || !last ? first.slice(0, 2) : `${first[0] ?? ''}${last[0] ?? ''}`
  return letters.toUpperCase()
}

function Identity({ name, workspace }: { name: string; workspace: string }) {
  return (
    <>
      <span className="bg-sidebar-primary text-sidebar-primary-foreground flex size-8 shrink-0 items-center justify-center rounded-full text-2xs font-medium [text-box:trim-both_cap_alphabetic]">
        {initials(name)}
      </span>
      <span className="grid min-w-0 flex-1 text-left leading-tight">
        <span className="text-sidebar-foreground truncate text-ui font-medium">{name}</span>
        <span className="text-muted-foreground truncate text-xs">{workspace}</span>
      </span>
    </>
  )
}

interface UserMenuProps {
  workspacePath: string | undefined
  onOpenSettings: () => void
  onPreloadSettings?: () => void
}

export function UserMenu({ workspacePath, onOpenSettings, onPreloadSettings }: UserMenuProps) {
  const appearance = useAppearance()
  const bridge = desktop
  const user = useQuery({
    queryKey: queryKeys.desktopUser,
    queryFn: bridge ? () => bridge.getUser() : skipToken,
  })
  const me = useMe()
  const version = useVersion()
  const signOut = useSignOut()
  const name = me.data?.subject.name ?? user.data?.name ?? (desktop ? '' : 'Local user')
  const workspaceName = useWorkspaceName(workspacePath)
  const accounts = version.data?.auth === 'session'
  const workspace = accounts && me.data ? `${workspaceName} · ${ROLE_LABELS[me.data.role]}` : workspaceName
  const appearanceLabel =
    APPEARANCE_OPTIONS.find((option) => option.value === appearance)?.label ?? appearance
  const drawnAppearance = useDrawnAppearance()
  const keptThemes = useKeptThemes()
  const themeChoices = themeOptions(useThemeChoices(), useThemes(), drawnAppearance, keptThemes?.unreadable)
  const drawnTheme = themeChoices.find((option) => option.chosen)?.theme

  async function openWorkspace() {
    if (!desktop) return
    try {
      await desktop.openWorkspace()
    } catch (error) {
      toast({
        title: "Couldn't open the workspace folder",
        type: 'error',
        description: (error as Error).message,
      })
    }
  }

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                aria-label="Account and settings"
                onPointerEnter={onPreloadSettings}
                onPointerDown={onPreloadSettings}
                onFocus={onPreloadSettings}
              />
            }
          >
            <Identity name={name} workspace={workspace} />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" sideOffset={8} size="lg" className="w-64">
            <div className="flex items-center gap-3 px-3 py-2">
              <Identity name={name} workspace={workspace} />
            </div>
            <DropdownMenuSeparator />

            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <AppearanceIcon />
                <span className="flex-1">Appearance</span>
                <span className="text-muted-foreground text-xs">{appearanceLabel}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent size="lg" className="w-40">
                <DropdownMenuRadioGroup
                  value={appearance}
                  onValueChange={(value) => setAppearance(value as Appearance)}
                >
                  {APPEARANCE_OPTIONS.map(({ value, label, icon: Icon }) => (
                    <DropdownMenuRadioItem key={value} value={value}>
                      <Icon />
                      {label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <StyleIcon />
                <span className="flex-1">Theme</span>
                <span className="text-muted-foreground text-xs">
                  {drawnTheme ? themeDisplayName(drawnTheme, drawnAppearance) : undefined}
                </span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent size="lg" className="w-52">
                <DropdownMenuRadioGroup
                  value={drawnTheme?.id}
                  onValueChange={(id) => setTheme(drawnAppearance, id as string)}
                >
                  {themeChoices.map(({ theme }) => (
                    <DropdownMenuRadioItem key={theme.id} value={theme.id}>
                      <ThemePreview
                        theme={theme}
                        appearance={drawnAppearance}
                        className="h-5 w-8 rounded-sm"
                      />
                      <span className="min-w-0 truncate">{themeDisplayName(theme, drawnAppearance)}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            <DropdownMenuItem
              onPointerEnter={onPreloadSettings}
              onFocus={onPreloadSettings}
              onClick={onOpenSettings}
            >
              <SettingsIcon />
              Settings
              <Shortcut keys="Mod-," variant="text" />
            </DropdownMenuItem>

            {desktop && (
              <DropdownMenuItem onClick={() => void openWorkspace()}>
                <WorkspaceIcon />
                Open workspace folder
              </DropdownMenuItem>
            )}

            <DropdownMenuSeparator />

            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <HelpIcon />
                Help
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent size="lg" className="w-48">
                {desktop && (
                  <DropdownMenuItem onClick={() => desktop?.showAbout()}>
                    <InfoIcon />
                    About Etlo
                  </DropdownMenuItem>
                )}
                <p className="text-muted-foreground px-3 py-1.5 text-xs">Version {appVersion}</p>
              </DropdownMenuSubContent>
            </DropdownMenuSub>

            {(embedded || (served && accounts)) && <DropdownMenuSeparator />}
            {embedded && (
              <DropdownMenuItem onClick={disconnect}>
                <UnplugIcon />
                Disconnect
              </DropdownMenuItem>
            )}
            {served && accounts && (
              <DropdownMenuItem disabled={signOut.isPending} onClick={() => signOut.mutate()}>
                <LogOutIcon />
                Sign out
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
