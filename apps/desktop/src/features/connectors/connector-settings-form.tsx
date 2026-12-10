import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Skeleton } from '~/components/ui/skeleton'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { CompactSettingsForm } from './compact-settings-form'
import type { SettingsSave } from './compact-settings-reducer'

export function ConnectorSettingsForm({ id, onSaved }: { id: string; onSaved?: () => void }) {
  const queryClient = useQueryClient()
  const detail = useQuery({
    queryKey: queryKeys.connector.one(id),
    queryFn: () => client.connectors.get(id),
  })
  if (!detail.data) {
    return (
      <div aria-hidden className="flex flex-col gap-4">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
        <Skeleton className="h-7.5 w-28 rounded-md" />
      </div>
    )
  }
  const connector = detail.data

  async function save({ changes }: SettingsSave) {
    const secretKeys = new Set(connector.configFields.filter((f) => f.type === 'secret').map((f) => f.key))
    const config: Record<string, unknown> = {}
    const secrets: Record<string, string> = {}
    for (const [key, value] of Object.entries(changes)) {
      if (secretKeys.has(key)) secrets[key] = String(value)
      else config[key] = value
    }
    await client.connectors.saveTestSettings(id, { config, secrets })
    await queryClient.invalidateQueries({ queryKey: queryKeys.connector.one(id) })
  }

  return (
    <CompactSettingsForm
      key={id}
      connector={connector}
      saved={connector.testSettings}
      onSave={save}
      onSaved={onSaved}
    />
  )
}
