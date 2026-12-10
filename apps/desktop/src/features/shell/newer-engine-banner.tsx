import { XIcon } from 'lucide-react'
import { dismissedVersionStore, engineIsNewer } from '~/app-root-store'
import { PanelNotice } from '~/components/panel-notice'
import { Button } from '~/components/ui/button'
import { useVersion } from '~/lib/auth'
import { useStore } from '~/lib/effect-store'
import { version as appVersion } from '../../../package.json'

export function NewerEngineBanner() {
  const version = useVersion()
  const dismissed = useStore(dismissedVersionStore)
  const engineVersion = version.data?.version
  if (!engineVersion || dismissed === engineVersion || !engineIsNewer(engineVersion, appVersion)) return null
  return (
    <PanelNotice
      tone="warning"
      action={
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss version notice"
          tooltip="Dismiss"
          onClick={() => dismissedVersionStore.dismiss(engineVersion)}
        >
          <XIcon />
        </Button>
      }
    >
      This engine (v{engineVersion}) is newer than this app (v{appVersion}); update the app.
    </PanelNotice>
  )
}
