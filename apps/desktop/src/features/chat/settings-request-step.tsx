import type { ReactNode } from 'react'
import { createSettingsRequestStore } from '~/features/chat/settings-request-store'
import { deferredComponent } from '~/lib/deferred-component'
import { useLocalStore, useStore } from '~/lib/effect-store'

const ConnectorSettingsForm = deferredComponent(() =>
  import('~/features/connectors/connector-settings-form').then((m) => m.ConnectorSettingsForm),
)

export function SettingsRequest({
  id,
  header,
  onSend,
}: {
  id: string
  header: ReactNode
  onSend: (text: string) => void
}) {
  const store = useLocalStore(createSettingsRequestStore)
  const saved = useStore(store)
  return (
    <div className="flex flex-col gap-3">
      {header}
      {saved ? (
        <p className="text-muted-foreground text-xs">Settings saved.</p>
      ) : (
        <div className="bg-subtle border-border rounded-lg border p-3">
          <ConnectorSettingsForm id={id} onSaved={() => store.complete(id, onSend)} />
        </div>
      )}
    </div>
  )
}
