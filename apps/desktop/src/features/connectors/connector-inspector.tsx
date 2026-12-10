import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { EllipsisIcon, FileJsonIcon, FlaskConicalIcon } from 'lucide-react'
import { ConnectorsIcon, ErrorIcon, InfoIcon } from '~/components/icons'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { ConnectorIcon } from '~/components/connector-icon'
import { FixWithAgentButton } from '~/components/fix-with-agent-button'
import { KeyValueRow } from '~/components/key-value-row'
import { PageBody } from '~/components/page-body'
import { PanelNotice } from '~/components/panel-notice'
import { Status } from '~/components/status'
import { StatusDot } from '~/components/status-dot'
import { Button } from '~/components/ui/button'
import { CardTitle } from '~/components/ui/card'
import { CodeBlock, CodeBlockContent, CodeBlockCopyButton, CodeBlockLine } from '~/components/ui/code-block'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '~/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '~/components/ui/popover'
import { Skeleton } from '~/components/ui/skeleton'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { testAnswerToasts } from '~/features/connectors/connector-call-answers'
import {
  createConnectorRemoval,
  createConnectorSettingsDialog,
} from '~/features/connectors/connector-dialogs-store'
import { ConnectorSettingsForm } from '~/features/connectors/connector-settings-form'
import { ConnectorStreamsPanel } from '~/features/connectors/connector-streams-panel'
import { ConnectorTestResultView } from '~/features/connectors/connector-test-result'
import {
  fixConnectorSpecPrompt,
  formatConnectorHosts,
  type ConnectorInspectorTab,
} from '~/features/connectors/connectors-workbench-store'
import { Fold } from '~/features/connectors/fold'
import { usePublishConnectorDialog } from '~/features/connectors/publish-connector-dialog'
import { UpdateFromCommunity } from '~/features/connectors/update-from-community'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ConnectorDetail, type ConnectorSummary, type ConnectorTestResult } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { plural, timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

type TestTone = 'ok' | 'warning' | 'failed' | 'idle'

const STATUS_TONE = { ok: 'ok', idle: 'idle', warning: 'warning', failed: 'error' } as const
const INSPECTOR_HEADER = 'border-border flex flex-wrap items-center justify-between gap-3 border-b px-6 py-4'

function connectorTestStatus(
  connector: ConnectorSummary,
  test: ConnectorTestResult | null | undefined,
): readonly [TestTone, string] {
  if (connector.errors.length > 0) return ['failed', plural(connector.errors.length, 'spec error')]
  if (!test) return ['idle', 'Not tested yet']
  const tested = timeAgo(test.testedAt, undefined, 'narrow')
  if (test.streams.some((stream) => stream.error)) return ['failed', `Failed ${tested}`]
  if (test.streams.some((stream) => stream.warnings.length > 0)) return ['warning', `Warnings ${tested}`]
  return ['ok', `Passed ${tested}`]
}

function ConnectorMenu({
  connector,
  onPublish,
  onDelete,
}: {
  connector: ConnectorSummary
  onPublish?: () => void
  onDelete?: () => void
}) {
  if (!onPublish && !onDelete) return null
  const inUse = connector.sources.length > 0
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="icon"
            aria-label={`More actions for ${connector.name}`}
            tooltip="More actions"
          >
            <EllipsisIcon />
          </Button>
        }
      />
      <DropdownMenuContent align="end" className="min-w-52">
        {onPublish && <DropdownMenuItem onClick={onPublish}>Publish…</DropdownMenuItem>}
        {onDelete && (
          <DropdownMenuItem variant="destructive" disabled={inUse} onClick={onDelete}>
            Delete
            {inUse && (
              <DropdownMenuShortcut>
                Used by {plural(connector.sources.length, 'source')}
              </DropdownMenuShortcut>
            )}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function SettingsDialog({ id, name }: { id: string; name: string }) {
  const dialog = useLocalStore(createConnectorSettingsDialog)
  const open = useStore(dialog)
  return (
    <Dialog open={open} onOpenChange={dialog.setOpen}>
      <DialogTrigger render={<Button variant="outline">Settings</Button>} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Test settings for {name}</DialogTitle>
          <DialogDescription>
            Used when testing, and as defaults for the first source you add.
          </DialogDescription>
        </DialogHeader>
        <ConnectorSettingsForm id={id} onSaved={dialog.close} />
      </DialogContent>
    </Dialog>
  )
}

function DeleteConnectorDialog({
  connector,
  open,
  onOpenChange,
  onConfirm,
}: {
  connector: ConnectorSummary
  open: boolean
  onOpenChange: (open: boolean) => void
  onConfirm: (remove: () => Promise<unknown>) => void
}) {
  const remove = useMutation({
    mutationFn: () => client.connectors.delete(connector.id),
    onError: (error) => reportError(error, 'delete the connector'),
  })
  return (
    <ConfirmDeleteDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Delete ${connector.name}?`}
      description={`Removes connectors/${connector.id}. You can undo this from History.`}
      action="Delete connector"
      pending={remove.isPending}
      onConfirm={() => onConfirm(remove.mutateAsync)}
    />
  )
}

function SpecCodeView({ id, spec }: { id: string; spec: unknown }) {
  const text = JSON.stringify(spec, null, 2)
  const lines = useHighlightedCode(text, 'json')
  return (
    <Panel>
      <PanelHeader className="flex-nowrap">
        <FileJsonIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-mono text-xs">connectors/{id}/connector.json</span>
        <CodeBlockCopyButton value={text} size="icon-sm" />
      </PanelHeader>
      <CodeBlock variant="flush">
        <CodeBlockContent className="max-h-[34rem]">
          {lines.map((line, index) => (
            <CodeBlockLine key={index}>{line}</CodeBlockLine>
          ))}
        </CodeBlockContent>
      </CodeBlock>
    </Panel>
  )
}

function TestTabBody({
  connector,
  loading,
  lastTest,
  previousTest,
  testing,
  onRunTest,
}: {
  connector: ConnectorSummary
  loading: boolean
  lastTest: ConnectorTestResult | null | undefined
  previousTest: ConnectorTestResult | null | undefined
  testing: boolean
  onRunTest: () => void
}) {
  if (loading) {
    return (
      <div className="flex flex-col gap-3">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
    )
  }
  if (!lastTest) {
    return (
      <Empty variant="bordered" className="py-12">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <FlaskConicalIcon />
          </EmptyMedia>
          <EmptyTitle>Not tested yet</EmptyTitle>
          <EmptyDescription>
            Run a live test to verify authentication, inspect HTTP requests, and preview sample rows.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            variant="outline"
            pending={testing}
            disabled={connector.errors.length > 0}
            onClick={onRunTest}
          >
            Run test
          </Button>
        </EmptyContent>
      </Empty>
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <ConnectorTestResultView result={lastTest} />
      {previousTest && (
        <Fold label="Previous test">
          <ConnectorTestResultView result={previousTest} />
        </Fold>
      )}
    </div>
  )
}

function originLabel(connector: ConnectorSummary): string {
  if (connector.origin === 'builtin') return 'Built-in'
  if (connector.addedFrom) {
    const base =
      connector.addedFrom.version === connector.version
        ? connector.addedFrom.connector
        : `${connector.addedFrom.connector} v${connector.addedFrom.version}`
    return connector.editedFromCommunity ? `${base} (edited)` : base
  }
  return `connectors/${connector.id}`
}

function ConnectorInfoPopover({
  connector,
  statusNode,
}: {
  connector: ConnectorSummary
  statusNode?: React.ReactNode
}) {
  const host = formatConnectorHosts(connector.hosts)
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={`Details for ${connector.name}`}
            tooltip="Details"
            className="shrink-0"
          >
            <InfoIcon />
          </Button>
        }
      />
      <PopoverContent variant="list" align="start" className="divide-divider w-80 divide-y">
        <div className="flex items-baseline justify-between gap-2 px-3 py-3">
          <PopoverTitle className="truncate">{connector.name}</PopoverTitle>
          {connector.version && (
            <span className="text-muted-foreground shrink-0 font-mono text-xs">v{connector.version}</span>
          )}
        </div>
        <div className="flex flex-col px-3 py-2">
          <KeyValueRow label="Origin">
            <span className="font-mono text-xs">{originLabel(connector)}</span>
          </KeyValueRow>
          <KeyValueRow label="Used by">
            {connector.sources.length > 0 ? connector.sources.join(', ') : 'Unused'}
          </KeyValueRow>
          <KeyValueRow label="Allowed hosts">
            {host.mono ? <span className="font-mono text-xs">{host.text}</span> : host.text}
          </KeyValueRow>
          {statusNode && <KeyValueRow label="Last test">{statusNode}</KeyValueRow>}
        </div>
      </PopoverContent>
    </Popover>
  )
}

function SpecErrorsNotice({
  connector,
  onStartInNewChat,
}: {
  connector: ConnectorSummary
  onStartInNewChat: (request: string) => void
}) {
  if (connector.errors.length === 0) return null
  return (
    <PanelNotice
      tone="error"
      icon={<ErrorIcon />}
      action={<FixWithAgentButton onFix={() => onStartInNewChat(fixConnectorSpecPrompt(connector))} />}
    >
      <ul className="flex flex-col gap-1">
        {connector.errors.map((error) => (
          <li key={error}>{error}</li>
        ))}
      </ul>
    </PanelNotice>
  )
}

function subtitleFor(connector: ConnectorSummary): string {
  if (connector.origin === 'builtin') return 'Built-in'
  if (connector.addedFrom) {
    return connector.editedFromCommunity
      ? `${connector.addedFrom.connector} · edited`
      : connector.addedFrom.connector
  }
  return 'Private'
}

function InspectorIdentity({
  connector,
  statusNode,
}: {
  connector: ConnectorSummary
  statusNode?: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <ConnectorIcon connector={connector} />
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <CardTitle className="truncate">{connector.name}</CardTitle>
          {connector.version && (
            <span className="text-muted-foreground shrink-0 font-mono text-xs">v{connector.version}</span>
          )}
          <ConnectorInfoPopover connector={connector} statusNode={statusNode} />
        </div>
        <span className="text-muted-foreground truncate text-xs">{subtitleFor(connector)}</span>
      </div>
    </div>
  )
}

function InspectorTabs({
  tab,
  streamCount,
  hasSpec,
  testTone,
  onTabChange,
}: {
  tab: ConnectorInspectorTab
  streamCount: number
  hasSpec: boolean
  testTone: TestTone
  onTabChange: (tab: ConnectorInspectorTab) => void
}) {
  return (
    <Tabs value={tab} onValueChange={(next) => onTabChange(next as ConnectorInspectorTab)}>
      <TabsList variant="bar">
        <TabsTrigger value="streams">
          Streams
          <TabCount>{streamCount}</TabCount>
        </TabsTrigger>
        <TabsTrigger value="test">
          Last test
          {(testTone === 'failed' || testTone === 'warning') && <StatusDot tone={testTone} />}
        </TabsTrigger>
        {hasSpec && <TabsTrigger value="spec">Spec</TabsTrigger>}
      </TabsList>
    </Tabs>
  )
}

function ProjectInspectorBody({
  connector,
  tab,
  hasSpec,
  spec,
  streamDetails,
  loading,
  lastTest,
  previousTest,
  testing,
  testTone,
  onTabChange,
  onRunTest,
}: {
  connector: ConnectorSummary
  tab: ConnectorInspectorTab
  hasSpec: boolean
  spec: unknown
  streamDetails: ConnectorDetail['streamDetails'] | undefined
  loading: boolean
  lastTest: ConnectorTestResult | null | undefined
  previousTest: ConnectorTestResult | null | undefined
  testing: boolean
  testTone: TestTone
  onTabChange: (tab: ConnectorInspectorTab) => void
  onRunTest: () => void
}) {
  const activeTab: ConnectorInspectorTab = tab === 'spec' && !hasSpec ? 'streams' : tab
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <PageBody width="full">
        <InspectorTabs
          tab={activeTab}
          streamCount={connector.streams?.length ?? 0}
          hasSpec={hasSpec}
          testTone={testTone}
          onTabChange={onTabChange}
        />
        {activeTab === 'streams' && (
          <ConnectorStreamsPanel connector={connector} streamDetails={streamDetails} loading={loading} />
        )}
        {activeTab === 'test' && (
          <TestTabBody
            connector={connector}
            loading={loading}
            lastTest={lastTest}
            previousTest={previousTest}
            testing={testing}
            onRunTest={onRunTest}
          />
        )}
        {activeTab === 'spec' && hasSpec && <SpecCodeView id={connector.id} spec={spec} />}
      </PageBody>
    </div>
  )
}

function ProjectConnectorInspector({
  connector,
  tab,
  onTabChange,
  onStartInNewChat,
}: {
  connector: ConnectorSummary
  tab: ConnectorInspectorTab
  onTabChange: (tab: ConnectorInspectorTab) => void
  onStartInNewChat: (request: string) => void
}) {
  const queryClient = useQueryClient()
  const removal = useLocalStore(createConnectorRemoval)
  const deleting = useStore(removal)
  const publish = usePublishConnectorDialog(connector)
  const detail = useQuery({
    queryKey: queryKeys.connector.one(connector.id),
    queryFn: () => client.connectors.get(connector.id),
  })
  const test = useMutation({
    mutationFn: () => client.connectors.test(connector.id),
    onSuccess: (outcome) => {
      for (const shown of testAnswerToasts(outcome)) toast(shown)
      void queryClient.invalidateQueries({ queryKey: queryKeys.connector.one(connector.id) })
      onTabChange('test')
    },
    onError: (error) => reportError(error, 'test the connector'),
  })

  const data = detail.data
  const lastTest = data?.lastTest
  const [tone, status] = connectorTestStatus(connector, lastTest)
  const hasSpec = data?.spec != null

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className={INSPECTOR_HEADER}>
        <InspectorIdentity
          connector={connector}
          statusNode={
            <Status
              tone={STATUS_TONE[tone]}
              label={test.isPending ? 'Testing…' : status}
              pending={test.isPending}
            />
          }
        />
        <div className="flex shrink-0 items-center gap-2">
          <UpdateFromCommunity connector={connector} />
          <Button
            variant="outline"
            pending={test.isPending}
            disabled={connector.errors.length > 0}
            onClick={() => test.mutate()}
          >
            Run test
          </Button>
          <SettingsDialog id={connector.id} name={connector.name} />
          <ConnectorMenu
            connector={connector}
            onPublish={publish.canPublish ? publish.open : undefined}
            onDelete={removal.open}
          />
          {publish.dialog}
          <DeleteConnectorDialog
            connector={connector}
            open={deleting}
            onOpenChange={removal.setOpen}
            onConfirm={removal.confirm}
          />
        </div>
      </div>

      <SpecErrorsNotice connector={connector} onStartInNewChat={onStartInNewChat} />

      <ProjectInspectorBody
        connector={connector}
        tab={tab}
        hasSpec={hasSpec}
        spec={data?.spec}
        streamDetails={data?.streamDetails}
        loading={detail.isPending}
        lastTest={lastTest}
        previousTest={data?.previousTest}
        testing={test.isPending}
        testTone={tone}
        onTabChange={onTabChange}
        onRunTest={() => test.mutate()}
      />
    </div>
  )
}

export function ConnectorInspector({
  connector,
  tab,
  onTabChange,
  onStartInNewChat,
}: {
  connector: ConnectorSummary
  tab: ConnectorInspectorTab
  onTabChange: (tab: ConnectorInspectorTab) => void
  onStartInNewChat: (request: string) => void
}) {
  if (connector.origin === 'project') {
    return (
      <ProjectConnectorInspector
        connector={connector}
        tab={tab}
        onTabChange={onTabChange}
        onStartInNewChat={onStartInNewChat}
      />
    )
  }
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className={INSPECTOR_HEADER}>
        <InspectorIdentity connector={connector} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <PageBody width="full">
          <Empty variant="bordered" className="py-12">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <ConnectorsIcon />
              </EmptyMedia>
              <EmptyTitle>Built-in connector</EmptyTitle>
              <EmptyDescription>
                Maintained by Etlo. Add a source from the Data page to configure tables and sync schedules.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </PageBody>
      </div>
    </div>
  )
}
