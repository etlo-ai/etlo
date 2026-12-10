import { Button } from '~/components/ui/button'
import { toast } from '~/components/ui/toast'
import { CommunityHandleGroup } from '~/features/settings/community-handle-row'
import {
  ProjectCurrencyRow,
  ProjectWeekStartRow,
  WorkspaceNameRow,
} from '~/features/settings/project-settings-rows'
import { ProjectTimezoneRow } from '~/features/settings/project-timezone-row'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsValue,
} from '~/features/settings/settings-row'
import { served } from '~/lib/auth'
import { desktop } from '~/lib/desktop'
import { workspaceLabel } from '~/lib/format'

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

export function GeneralSection({ workspacePath }: { workspacePath: string | undefined }) {
  const folderName = workspaceLabel(workspacePath)
  return (
    <>
      <SettingsGroup title="Workspace">
        <WorkspaceNameRow workspacePath={workspacePath} />
        <SettingsRow
          title={served ? 'Workspace' : 'Workspace folder'}
          description={
            served
              ? 'Its data, models and dashboards live on the machine that runs the engine.'
              : (workspacePath ?? 'Where your data, models and dashboards live on this computer.')
          }
        >
          <SettingsRowActions>
            <SettingsValue>{folderName}</SettingsValue>
            {desktop && (
              <Button variant="outline" onClick={() => void openWorkspace()}>
                Open
              </Button>
            )}
          </SettingsRowActions>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Locale"
        note="Stored in project.json so everyone sees the same days, weeks and currency."
      >
        <ProjectTimezoneRow />
        <ProjectWeekStartRow />
        <ProjectCurrencyRow />
      </SettingsGroup>

      <CommunityHandleGroup />
    </>
  )
}
