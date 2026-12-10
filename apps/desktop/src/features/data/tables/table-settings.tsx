import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { FieldError } from '~/components/ui/field'
import { toast } from '~/components/ui/toast'
import type { ConfigField } from '~/features/connectors/setup-progress'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { client, type FormConnector } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { DatabaseTables } from '../database/database-tables'
import { changesRead } from './table-picker'
import {
  confirmedHostsOf,
  initialTableSettings,
  picksOf,
  picksSavable,
  picksShown,
  saveErrorShown,
  revisionOf,
  savedPicks,
  tableSettingsReducer,
  tablesSaveCall,
  type TablesSaveCall,
} from './table-settings-reducer'
import { useSourceTables } from '../sources/use-source-tables'

interface TableSettingsProps {
  source: { id: string; name: string }
  connector: FormConnector
  field: ConfigField
  config: Record<string, unknown>
}

export function TableSettings({ source, connector, field, config }: TableSettingsProps) {
  const queryClient = useQueryClient()
  const store = useEffectStore(tableSettingsReducer, () => initialTableSettings, {
    'show-toast': (_state, { title }) => {
      toast({ title, type: 'success' })
    },
  })
  const { dispatch } = store
  const picks = useSelector(store, picksOf)
  const confirmedHosts = useSelector(store, confirmedHostsOf)
  const revision = useSelector(store, revisionOf)
  const saved = savedPicks(connector, field, config)
  const shown = picksShown({ picks }, saved)
  const load = useSourceTables({
    connector,
    typed: {},
    confirmedHosts,
    acceptedHostKeys: {},
    source: source.id,
  })

  const save = useMutation({
    mutationFn: ({ config: changes, confirmedHosts }: TablesSaveCall) =>
      client.sources.edit(source.id, { config: changes, confirmedHosts }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.sourceSettings(source.id) }),
  })
  const savable = picksSavable(saved, shown)
  const error = saveErrorShown({ revision }, save)

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        const call = tablesSaveCall({ revision, confirmedHosts }, connector, field, shown)
        save.mutate(call, {
          onSuccess: () => dispatch({ type: 'tables-saved', revision: call.revision, source: source.name }),
        })
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        <DatabaseTables
          load={load}
          picked={shown.tables}
          cursors={shown.cursors}
          changes={changesRead(connector, (key) => config[key])}
          snapshotDays={shown.snapshotDays}
          onChange={(tables) => dispatch({ type: 'tables-picked', saved, tables })}
          onCursorChange={(table, cursor) => dispatch({ type: 'cursor-picked', saved, table, cursor })}
          onSnapshotDaysChange={(table, days) =>
            dispatch({ type: 'snapshot-days-picked', saved, table, days })
          }
          onConfirmHosts={(hosts) => dispatch({ type: 'hosts-confirmed', hosts })}
        />
      </div>
      <div className="flex flex-col gap-3 border-t px-6 py-3">
        {error && <FieldError>{error}</FieldError>}
        <div className="flex items-center gap-4">
          <p className="text-muted-foreground min-w-0 flex-1 text-xs">
            A table unticked keeps its table in the warehouse; one ticked, or whose cursor column changed, is
            read whole on the next sync.
          </p>
          <Button type="submit" disabled={!savable} pending={save.isPending}>
            Save tables
          </Button>
        </div>
      </div>
    </form>
  )
}
