import { SectionTitle } from '~/components/section'
import type { ReactNode } from 'react'
import { throughATunnel } from '@etlo/connector-sdk/tunnel-settings'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListChecksIcon } from 'lucide-react'
import { ConnectorsIcon, ErrorIcon, TableIcon } from '~/components/icons'
import { ConnectorIcon } from '~/components/connector-icon'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '~/components/ui/dialog'
import { FieldError } from '~/components/ui/field'
import { Spinner } from '~/components/ui/spinner'
import { TabCount, Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { CompactSettingsForm } from '~/features/connectors/compact-settings-form'
import type { SettingsSave } from '~/features/connectors/compact-settings-reducer'
import {
  client,
  type ConnectorSummary,
  type SettingsSaved,
  type SourceSettings,
  type SourceOverview,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { BastionKey } from '../database/bastion-key'
import { settingsSavedToast } from './left-behind'
import { showLeftBehind } from './left-behind-notice'
import { streamChoice } from '../database/stream-selection'
import { LiveStreamSettings, StreamSettings } from '../database/stream-settings'
import { savedTables } from '../tables/table-picker'
import { TableSettings } from '../tables/table-settings'
import { approvalsOf, asksApproval, WebsiteReach } from '../database/website-reach'

interface SourceSettingsDialogProps {
  source: SourceOverview
  connector: ConnectorSummary
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function SourceSettingsDialog({ source, connector, open, onOpenChange }: SourceSettingsDialogProps) {
  const settings = useQuery({
    queryKey: queryKeys.sourceSettings(source.id),
    queryFn: () => client.sources.settings(source.id),
    enabled: open,
    staleTime: 0,
  })
  const subtitle =
    source.name === connector.name
      ? 'Changes apply from the next sync'
      : `${connector.name} · changes apply from the next sync`

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl" className="flex h-[min(40rem,calc(100dvh-4rem))] flex-col gap-0 p-0">
        <div className="border-divider flex items-center gap-3 border-b px-6 py-4 pr-12">
          <ConnectorIcon connector={connector} size={36} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <DialogTitle className="truncate">{source.name}</DialogTitle>
            <DialogDescription>{subtitle}</DialogDescription>
          </div>
        </div>
        {settings.data ? (
          <SettingsTabs
            source={source}
            connector={connector}
            settings={settings.data}
            onSaved={() => onOpenChange(false)}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            {settings.isError ? (
              <Alert variant="destructive" role="alert">
                <ErrorIcon />
                <AlertDescription>Couldn't load the settings: {settings.error.message}</AlertDescription>
              </Alert>
            ) : (
              <Spinner />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

interface SettingsTabsProps {
  source: SourceOverview
  connector: ConnectorSummary
  settings: SourceSettings
  onSaved: () => void
}

function streamsCountLabel(
  connector: ConnectorSummary,
  streams: NonNullable<SourceSettings['streams']> | null,
) {
  if (connector.hasStreamTemplates || !streams) return null
  const on = streams.filter((stream) => stream.enabled).length
  return `${on}/${streams.length}`
}

function SettingsTabs({ source, connector, settings, onSaved }: SettingsTabsProps) {
  const queryClient = useQueryClient()
  const streams = streamChoice(settings.streams)
  const hasStreamsTab = connector.hasStreamTemplates || streams !== null
  const countLabel = streamsCountLabel(connector, streams)
  const tables = connector.configFields.find((field) => field.type === 'tables')
  const save = ({ changes, confirmedHosts, approval, acceptedHostKeys }: SettingsSave) =>
    client.sources.edit(source.id, {
      config: changes,
      confirmedHosts,
      acceptedHostKeys,
      ...(approval.status === 'approved' ? { approvedReplication: approval.names } : {}),
    })

  function saved({ left }: SettingsSaved) {
    if (connector.hasStreamTemplates) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.sourceStreams.all })
    }
    const told = settingsSavedToast(source.name, left)
    if (told.kind === 'left') showLeftBehind(told)
    else toast({ title: told.title, type: 'success' })
    onSaved()
  }

  return (
    <Tabs defaultValue="connection" orientation="vertical" className="min-h-0 flex-1 gap-0">
      <TabsList className="bg-subtle border-divider w-44 shrink-0 border-r p-2">
        <TabsTrigger value="connection">
          <ConnectorsIcon />
          Connection
        </TabsTrigger>
        {hasStreamsTab && (
          <TabsTrigger value="streams">
            <ListChecksIcon />
            Streams
            {countLabel && <TabCount className="ms-auto">{countLabel}</TabCount>}
          </TabsTrigger>
        )}
        {tables && (
          <TabsTrigger value="tables">
            <TableIcon />
            Tables
            <TabCount className="ms-auto">{savedTables(settings.config[tables.key]).length}</TabCount>
          </TabsTrigger>
        )}
      </TabsList>
      <TabsContent value="connection" keepMounted className="flex min-w-0 flex-1 flex-col data-hidden:hidden">
        <PaneHeading title="Connection">What this source connects with.</PaneHeading>
        <CompactSettingsForm
          connector={connector}
          saved={settings}
          source={source.id}
          account={source.account}
          onSave={save}
          onSaved={saved}
          panel
        />
        {throughATunnel(settings.config) && <BastionKey source={source} />}
        <WebsiteApprovals source={source} reach={settings.toApprove} />
      </TabsContent>
      {hasStreamsTab && (
        <StreamsTabContent source={source} connector={connector} settings={settings} streams={streams} />
      )}
      {tables && (
        <TabsContent value="tables" className="flex min-w-0 flex-1 flex-col data-hidden:hidden">
          <PaneHeading title="Tables">
            The database's tables this source reads. A table not ticked isn't read.
          </PaneHeading>
          <TableSettings source={source} connector={connector} field={tables} config={settings.config} />
        </TabsContent>
      )}
    </Tabs>
  )
}

function StreamsTabContent({
  source,
  connector,
  settings,
  streams,
}: {
  source: SourceOverview
  connector: ConnectorSummary
  settings: SourceSettings
  streams: NonNullable<SourceSettings['streams']> | null
}) {
  return (
    <TabsContent
      value="streams"
      keepMounted={!connector.hasStreamTemplates}
      className="flex min-w-0 flex-1 flex-col data-hidden:hidden"
    >
      <PaneHeading title="Streams">
        The tables this source syncs. A stream turned off stops syncing.
      </PaneHeading>
      {connector.hasStreamTemplates ? (
        <LiveStreamSettings source={source} connector={connector} config={settings.config} />
      ) : (
        streams && <StreamSettings source={source} streams={streams} />
      )}
    </TabsContent>
  )
}

interface WebsiteApprovalsProps {
  source: SourceOverview
  reach: SourceSettings['toApprove']
}

function WebsiteApprovals({ source, reach }: WebsiteApprovalsProps) {
  const approve = useMutation({
    mutationFn: () => client.sources.edit(source.id, { config: {}, ...approvalsOf(reach) }),
    onSuccess: () =>
      toast({ title: `Approved for ${source.name}. Syncs use them from now on.`, type: 'success' }),
  })
  if (!asksApproval(reach)) return null
  return (
    <div className="mx-6 mb-6 flex flex-col gap-2 rounded-md border px-3 py-2 text-xs">
      <WebsiteReach reach={reach} />
      <span className="text-muted-foreground">
        The connector lists these for you to approve; approve them again after it changed.
      </span>
      {approve.error && <FieldError>{approve.error.message}</FieldError>}
      <Button size="sm" className="self-start" pending={approve.isPending} onClick={() => approve.mutate()}>
        Approve
      </Button>
    </div>
  )
}

function PaneHeading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 px-6 pt-6 pb-4">
      <SectionTitle level={3}>{title}</SectionTitle>
      <p className="text-muted-foreground text-xs">{children}</p>
    </div>
  )
}
