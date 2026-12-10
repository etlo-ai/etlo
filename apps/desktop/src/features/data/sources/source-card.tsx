import { ChevronRightIcon, EllipsisIcon } from 'lucide-react'
import { ConnectorIcon } from '~/components/connector-icon'
import { ConnectorLogo } from '~/components/connector-logo'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { FOCUS_RING } from '~/components/ui/focus'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { streamsLabel } from '~/features/data/database/stream-selection'
import { CopyReportButton } from '~/features/data/sources/copy-report-button'
import { DeleteSourceDialog } from '~/features/data/sources/delete-source-dialog'
import { ResyncDialog } from '~/features/data/sources/resync-dialog'
import { browserSourceOpenStorage, createSourceCardStore } from '~/features/data/sources/source-card-store'
import { hasSourceNotes, SourceNotes } from '~/features/data/sources/source-notes'
import { SourceSettingsDialog } from '~/features/data/sources/source-settings-dialog'
import { liveSync, stateLine, type LiveSync, type SourceState } from '~/features/data/sources/source-state'
import { SourceTables } from '~/features/data/sources/source-tables'
import { useSignInSource } from '~/hooks/use-sign-in-source'
import { useStopSync } from '~/hooks/use-stop-sync'
import { useSyncProgress } from '~/hooks/use-sync-progress'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ConnectorSummary, type Overview, type SourceOverview } from '~/lib/engine'
import { cadence, plural, timeAgo } from '~/lib/format'

function scheduleLabel(source: SourceOverview) {
  const minutes = source.schedule?.everyMinutes
  if (!minutes) return 'Manual sync'
  const words = cadence(minutes)
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function sourceDetails(source: SourceOverview, connector: ConnectorSummary | undefined) {
  return [
    source.connectorName !== source.name && source.connectorName,
    scheduleLabel(source),
    streamsLabel(connector?.streams, source.streams, connector?.hasStreamTemplates),
    source.tables.length > 0 && plural(source.tables.length, 'table'),
  ]
    .filter(Boolean)
    .join(' · ')
}

function SourceStatus({ state, sync }: { state: SourceState; sync: LiveSync }) {
  const [tone, label] = stateLine(state, sync)
  if (tone === 'syncing') return <Status tone="info" pending={sync === 'syncing'} label={label} />
  if (tone === 'failed') return <Status tone="error" label={label} />
  if (tone === 'warning') return <Status tone="warning" label={label} />
  if (state.kind === 'synced') {
    return <Status tone="ok" label={timeAgo(state.at, undefined, 'narrow')} title={label} />
  }
  return <Status tone="idle" label={label} />
}

function SourceSyncAction({
  syncing,
  stopping,
  onStop,
  onSync,
}: {
  syncing: boolean
  stopping: boolean
  onStop: () => void
  onSync: () => void
}) {
  if (syncing) {
    return (
      <Button variant="outline" size="sm" pending={stopping} onClick={onStop}>
        Stop sync
      </Button>
    )
  }
  return (
    <Button variant="outline" size="sm" onClick={onSync}>
      Sync now
    </Button>
  )
}

function SourceMenu({
  source,
  connector,
  syncing,
  onOpenDialog,
}: {
  source: SourceOverview
  connector: ConnectorSummary | undefined
  syncing: boolean
  onOpenDialog: (dialog: 'editing' | 'resyncing' | 'deleting') => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={`More actions for ${source.name}`}
            tooltip="More actions"
          >
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        {connector && <DropdownMenuItem onClick={() => onOpenDialog('editing')}>Settings…</DropdownMenuItem>}
        <DropdownMenuItem disabled={syncing} onClick={() => onOpenDialog('resyncing')}>
          Resync…
        </DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onClick={() => onOpenDialog('deleting')}>
          Delete…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function SourceCard({
  source,
  connector,
  dashboards,
  defaultOpen,
  searchQuery = '',
  onOpenTable,
}: {
  source: SourceOverview
  connector: ConnectorSummary | undefined
  dashboards: Overview['dashboards']
  defaultOpen: boolean
  searchQuery?: string
  onOpenTable: (table: string) => void
}) {
  const card = useLocalStore(() => createSourceCardStore(defaultOpen, browserSourceOpenStorage(source.id)))
  const { open, dialog } = useStore(card)
  const progress = useSyncProgress((all) => all[source.id])
  const sync = liveSync(source, progress)
  const syncing = sync !== null
  const stream = progress ? progress.stream : (source.progress?.stream ?? undefined)
  const partition = progress ? progress.partition : (source.progress?.partition ?? undefined)
  const stop = useStopSync()
  const stopping = syncing && (stop.isPending || Boolean(source.progress?.stopping))
  const signIn = useSignInSource()
  const state = syncing ? undefined : source.state
  const report = connector?.addedFrom && <CopyReportButton sourceId={source.id} />
  const noted = hasSourceNotes(source, state)

  return (
    <Collapsible open={open} onOpenChange={card.setOpen}>
      <Panel className="relative">
        {syncing && (
          <div aria-hidden className="bg-info/15 absolute inset-x-0 top-0 h-0.5 overflow-hidden">
            <div data-sync-bar className="bg-info h-full w-1/2 rounded-full" />
          </div>
        )}
        <PanelHeader border={open || noted ? 'bottom' : 'none'} className="flex-nowrap gap-3 py-3">
          <CollapsibleTrigger
            className={cn('group flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left', FOCUS_RING)}
            aria-label={`${open ? 'Hide' : 'Show'} the tables of ${source.name}`}
          >
            <ChevronRightIcon className="text-muted-foreground group-hover:text-foreground size-3.5 shrink-0 group-data-open:rotate-90" />
            {connector ? <ConnectorIcon connector={connector} /> : <ConnectorLogo id={source.connector} />}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm leading-tight font-medium">{source.name}</span>
              <span className="text-muted-foreground truncate text-xs tabular-nums">
                {progress?.message ?? sourceDetails(source, connector)}
              </span>
            </span>
          </CollapsibleTrigger>

          <SourceStatus state={source.state} sync={sync} />

          <div className="flex shrink-0 items-center gap-1">
            {state?.kind === 'sign_in' && (
              <Button
                variant="outline"
                size="sm"
                pending={signIn.isPending}
                onClick={() => signIn.mutate(source.id)}
              >
                Sign in
              </Button>
            )}
            <SourceSyncAction
              syncing={syncing}
              stopping={stopping}
              onStop={() => stop.mutate([source.id])}
              onSync={() => void client.sources.sync(source.id)}
            />
            <SourceMenu
              source={source}
              connector={connector}
              syncing={syncing}
              onOpenDialog={(target) => card.setDialog(target, true)}
            />
          </div>
        </PanelHeader>

        <div className={cn('flex flex-col', !open && '-mb-px')}>
          <SourceNotes source={source} state={state} report={report} />
        </div>

        <CollapsibleContent>
          <SourceTables
            source={source}
            connector={connector}
            syncing={syncing}
            stream={stream}
            partition={partition}
            searchQuery={searchQuery}
            onOpenTable={onOpenTable}
          />
        </CollapsibleContent>
      </Panel>

      <DeleteSourceDialog
        source={source}
        dashboards={dashboards}
        open={dialog === 'deleting'}
        onOpenChange={(next) => card.setDialog('deleting', next)}
        onDeleted={card.clearStoredOpen}
      />
      <ResyncDialog
        source={source}
        of="the source"
        open={dialog === 'resyncing'}
        onOpenChange={(next) => card.setDialog('resyncing', next)}
      />
      {connector && (
        <SourceSettingsDialog
          source={source}
          connector={connector}
          open={dialog === 'editing'}
          onOpenChange={(next) => card.setDialog('editing', next)}
        />
      )}
    </Collapsible>
  )
}
