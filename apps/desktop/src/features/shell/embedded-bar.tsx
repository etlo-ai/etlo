import { Button } from '~/components/ui/button'
import { disconnect, embedded, machineName } from '~/lib/desktop'

export function EmbeddedDragStrip() {
  if (!embedded) return null
  return <div className="absolute inset-x-0 top-0 h-12 [-webkit-app-region:drag]" />
}

export function DisconnectAction() {
  if (!embedded) return null
  return (
    <Button variant="ghost" tooltip={location.host} onClick={disconnect}>
      Disconnect from {machineName(location.hostname)}
    </Button>
  )
}
