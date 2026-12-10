import { Button } from '~/components/ui/button'
import { toast } from '~/components/ui/toast'
import { SettingsGroup, SettingsRow, SettingsValue } from '~/features/settings/settings-row'
import { useUpdateState } from '~/hooks/use-update-state'
import { desktop, type UpdateState } from '~/lib/desktop'
import { formatMoment } from '~/lib/format'
import { version } from '../../../package.json'

function updateRow(state: UpdateState): {
  description: string
  action?: 'check' | 'install'
  actionLabel?: string
  checking?: boolean
} {
  if (!desktop) {
    return { description: 'Updates are handled by the desktop app.' }
  }
  switch (state.status) {
    case 'unavailable':
      return { description: 'Updates are disabled in dev builds.' }
    case 'idle':
      return {
        description: 'Updates download in the background and install when you restart.',
        action: 'check',
        actionLabel: 'Check for updates',
      }
    case 'checking':
      return {
        description: 'Checking for updates…',
        action: 'check',
        actionLabel: 'Checking…',
        checking: true,
      }
    case 'up-to-date':
      return {
        description: `You're up to date (checked ${formatMoment(state.checkedAt)}).`,
        action: 'check',
        actionLabel: 'Check again',
      }
    case 'check-failed':
      return {
        description: `Couldn't check for updates: ${state.message}`,
        action: 'check',
        actionLabel: 'Try again',
      }
    case 'downloading':
      return { description: `Downloading ${state.version}… ${state.percent}%` }
    case 'ready':
      return {
        description: `${state.version} is ready to install.`,
        action: 'install',
        actionLabel: 'Restart to update',
      }
    case 'failed':
      return {
        description: `Couldn't install ${state.version} automatically. Download it and drag it into Applications.`,
        action: 'install',
        actionLabel: 'Download update',
      }
  }
}

async function openLogs() {
  if (!desktop) return
  try {
    await desktop.openLogs()
  } catch (error) {
    toast({
      title: "Couldn't open the logs folder",
      type: 'error',
      description: (error as Error).message,
    })
  }
}

export function AboutSection() {
  const update = updateRow(useUpdateState())
  return (
    <SettingsGroup title="Etlo">
      <SettingsRow title="Version" description="The build of the app you're running.">
        <SettingsValue>{version}</SettingsValue>
      </SettingsRow>
      <SettingsRow title="Updates" description={update.description}>
        {update.action === 'check' && (
          <Button variant="outline" pending={update.checking} onClick={() => void desktop?.checkForUpdates()}>
            {update.actionLabel}
          </Button>
        )}
        {update.action === 'install' && (
          <Button onClick={() => desktop?.installUpdate()}>{update.actionLabel}</Button>
        )}
      </SettingsRow>
      {desktop && (
        <SettingsRow title="Logs" description="Engine and app logs for troubleshooting.">
          <Button variant="outline" onClick={() => void openLogs()}>
            Open logs folder
          </Button>
        </SettingsRow>
      )}
      {desktop && (
        <SettingsRow title="About" description="Copyright and credits.">
          <Button variant="outline" onClick={() => desktop?.showAbout()}>
            Show About window
          </Button>
        </SettingsRow>
      )}
    </SettingsGroup>
  )
}
