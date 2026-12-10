import { useQuery } from '@tanstack/react-query'
import { ClockIcon } from 'lucide-react'
import { ModelCheckAlertIcon, ModelCheckIcon, WarningIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import { Status } from '~/components/status'
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { ItemButton } from '~/components/ui/item'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Skeleton } from '~/components/ui/skeleton'
import { TabCount, Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { FixModelWithAgentButton, ModelCheckHealthBadge } from '~/features/data/tables/model-check-badge'
import { CheckInspector, OutcomeIcon } from '~/features/data/tables/model-check-inspector'
import {
  checkDefinitionSummary,
  checkFinding,
  checkOutcomeBucket,
  modelNeedsFix,
  summarizeChecks,
  type ChecksSummary,
} from '~/features/data/tables/model-checks-model'
import { createModelChecksPanelStore, type CheckFilter } from '~/features/data/tables/model-checks-store'
import { usePrefillInNewChat } from '~/features/shell/editor-column'
import { canEdit, useMe } from '~/lib/auth'
import { cn } from '~/lib/cn'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import { useLocalStore, useStore } from '~/lib/effect-store'
import {
  client,
  type ModelCheck,
  type ModelCheckOutcome,
  type ModelChecksDetail,
  type ModelStatus,
} from '~/lib/engine'
import { timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

function UnreadableSidecarCard({ modelName, error }: { modelName: string; error: string }) {
  return (
    <Alert variant="destructive" role="alert">
      <WarningIcon />
      <AlertTitle className="flex items-center gap-2">
        Unreadable checks file
        <code className="font-normal">models/{modelName}.json</code>
      </AlertTitle>
      <AlertDescription className="flex flex-col gap-1">
        <p className="font-mono whitespace-pre-wrap">{error}</p>
        <p>This model fails closed until its checks sidecar is valid JSON matching the model check schema.</p>
      </AlertDescription>
    </Alert>
  )
}

function HeldLiveNotice({ modelName, detail }: { modelName: string; detail: ModelChecksDetail }) {
  if (!detail.heldLive || detail.status !== 'blocked') return null
  return (
    <Alert variant="warning">
      <WarningIcon />
      <AlertDescription>
        The latest build of <code className="font-mono">models.{modelName}</code> was blocked. Downstream
        models and dashboards are serving the last passing build.
      </AlertDescription>
    </Alert>
  )
}

function BuildErrorCard({ detail, modelStatus }: { detail: ModelChecksDetail; modelStatus?: ModelStatus }) {
  if (!modelStatus?.error || detail.sidecarError !== null || detail.status === 'blocked') return null
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>Model build error</AlertTitle>
      <AlertDescription className="font-mono whitespace-pre-wrap">{modelStatus.error}</AlertDescription>
    </Alert>
  )
}

function ChecksNotices({
  modelName,
  detail,
  modelStatus,
}: {
  modelName: string
  detail: ModelChecksDetail
  modelStatus?: ModelStatus
}) {
  return (
    <>
      <HeldLiveNotice modelName={modelName} detail={detail} />
      {detail.sidecarError !== null && (
        <UnreadableSidecarCard modelName={modelName} error={detail.sidecarError} />
      )}
      <BuildErrorCard detail={detail} modelStatus={modelStatus} />
    </>
  )
}

function PendingDefinitionRow({ definition }: { definition: ModelCheck }) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-mono text-xs font-medium">{definition.id}</span>
          <span className="text-muted-foreground font-mono text-2xs">{definition.kind}</span>
          <span className="text-muted-foreground text-2xs">
            · {definition.onFail === 'block' ? 'Blocks publish' : 'Warns'}
          </span>
        </div>
        <p className="text-muted-foreground truncate font-mono text-xs">
          {checkDefinitionSummary(definition)}
        </p>
      </div>
      <Status tone="idle" label="Pending" />
    </div>
  )
}

function SummaryIcon({ failed, warnings }: { failed: number; warnings: number }) {
  if (failed > 0) return <ModelCheckAlertIcon className="text-destructive-foreground size-3.5 shrink-0" />
  if (warnings > 0) return <WarningIcon className="text-warning-foreground size-3.5 shrink-0" />
  return <ModelCheckIcon className="text-success-foreground size-3.5 shrink-0" />
}

function ChecksFilterTabs({
  summary,
  filter,
  onFilter,
}: {
  summary: ChecksSummary
  filter: CheckFilter
  onFilter: (filter: CheckFilter) => void
}) {
  const filters: readonly [CheckFilter, string, number][] = [
    ['all', 'All', summary.total],
    ['failed', 'Failed', summary.failed],
    ['warning', 'Warnings', summary.warnings],
    ['passed', 'Passed', summary.passed],
  ]

  return (
    <Tabs value={filter} onValueChange={(next) => onFilter(next as CheckFilter)}>
      <TabsList variant="bar" size="sm" aria-label="Filter checks">
        {filters.map(([key, label, count]) => (
          <TabsTrigger key={key} value={key} aria-label={`${label} (${count})`}>
            {label}
            <TabCount>{count}</TabCount>
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}

function ChecksScoreStrip({ summary }: { summary: ChecksSummary }) {
  const denom = Math.max(summary.total, 1)
  return (
    <div className="bg-muted flex h-0.5 w-full shrink-0 overflow-hidden">
      {summary.passed > 0 && (
        <div className="bg-success h-full" style={{ width: `${(summary.passed / denom) * 100}%` }} />
      )}
      {summary.warnings > 0 && (
        <div className="bg-warning h-full" style={{ width: `${(summary.warnings / denom) * 100}%` }} />
      )}
      {summary.failed > 0 && (
        <div className="bg-destructive h-full" style={{ width: `${(summary.failed / denom) * 100}%` }} />
      )}
    </div>
  )
}

function CheckListRow({
  outcome,
  definition,
  selected,
  onSelect,
}: {
  outcome: ModelCheckOutcome
  definition: ModelCheck | undefined
  selected: boolean
  onSelect: () => void
}) {
  const bucket = checkOutcomeBucket(outcome)
  return (
    <ItemButton
      selected={selected}
      onClick={onSelect}
      className="relative flex-nowrap items-start gap-2 rounded-none px-4 focus-visible:ring-inset"
    >
      {selected && (
        <span
          className={cn(
            'absolute inset-y-0 start-0 w-0.5',
            bucket === 'failed' && 'bg-destructive',
            bucket === 'warning' && 'bg-warning',
            bucket === 'passed' && 'bg-success',
          )}
        />
      )}
      <span className="flex h-5 shrink-0 items-center">
        <OutcomeIcon bucket={bucket} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-ui font-medium">{checkFinding(outcome, definition)}</span>
        <span className="text-muted-foreground flex items-center gap-1.5 text-2xs">
          <span className="truncate font-mono">{outcome.id}</span>
          <span>·</span>
          <span className="shrink-0 font-mono">{outcome.kind}</span>
          <span className="ms-auto shrink-0 tabular-nums">{outcome.durationMs} ms</span>
        </span>
      </span>
    </ItemButton>
  )
}

function ChecksMasterDetail({
  modelName,
  detail,
  modelStatus,
}: {
  modelName: string
  detail: ModelChecksDetail
  modelStatus?: ModelStatus
}) {
  const panelStore = useLocalStore(createModelChecksPanelStore)
  const { filter, selectedId } = useStore(panelStore)
  const summary = summarizeChecks(detail)
  const definitionById = new Map(detail.definitions.map((definition) => [definition.id, definition]))
  const filtered = detail.checks.filter(
    (outcome) => filter === 'all' || checkOutcomeBucket(outcome) === filter,
  )
  const activeOutcome = filtered.find((outcome) => outcome.id === selectedId) ?? filtered[0]

  return (
    <div className="mx-6 my-4 flex min-h-0 flex-1 flex-col gap-3 overflow-hidden">
      <ChecksNotices modelName={modelName} detail={detail} modelStatus={modelStatus} />

      <Panel className="min-h-0 flex-1">
        <PanelHeader className="min-h-10 gap-x-3 gap-y-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <SummaryIcon failed={summary.failed} warnings={summary.warnings} />
            <span className="text-xs font-medium tabular-nums">
              {summary.passed} of {summary.total} checks passing
            </span>
            <ModelCheckHealthBadge status={detail.status} heldLive={detail.heldLive} />
            <span className="text-muted-foreground flex items-center gap-1 text-2xs tabular-nums">
              <ClockIcon className="size-3" />
              {detail.ranAt ? `Last run ${timeAgo(detail.ranAt)}` : 'Not run yet'} · {summary.totalDurationMs}{' '}
              ms
            </span>
          </div>
          <div className="ms-auto flex flex-wrap items-center gap-2">
            <ChecksFilterTabs summary={summary} filter={filter} onFilter={panelStore.setFilter} />
            {modelNeedsFix(modelStatus, detail) && <FixModelWithAgentButton model={modelName} />}
          </div>
        </PanelHeader>

        <ChecksScoreStrip summary={summary} />

        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(260px,38%)_1fr]">
          <div className="border-divider divide-divider min-h-0 divide-y overflow-auto border-b lg:border-e lg:border-b-0">
            {filtered.length === 0 ? (
              <Empty size="sm">
                <EmptyHeader>
                  <EmptyDescription>No checks match this filter.</EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" size="sm" onClick={() => panelStore.setFilter('all')}>
                    Show all checks
                  </Button>
                </EmptyContent>
              </Empty>
            ) : (
              filtered.map((outcome) => (
                <CheckListRow
                  key={outcome.id}
                  outcome={outcome}
                  definition={definitionById.get(outcome.id)}
                  selected={activeOutcome?.id === outcome.id}
                  onSelect={() => panelStore.select(outcome.id)}
                />
              ))
            )}
          </div>

          <div className="min-h-0 overflow-auto">
            {activeOutcome && (
              <CheckInspector outcome={activeOutcome} definition={definitionById.get(activeOutcome.id)} />
            )}
          </div>
        </div>
      </Panel>
    </div>
  )
}

function AddChecksButton({ modelName }: { modelName: string }) {
  const me = useMe()
  const prefillInNewChat = usePrefillInNewChat()
  if (!me.data || !canEdit(me.data.role)) return null
  return (
    <Button
      onClick={() =>
        prefillInNewChat(
          `Add data quality checks for models.${modelName} in models/${modelName}.json (uniqueness, not-null, and key business invariants).`,
        )
      }
    >
      <AgentIcon data-icon="inline-start" />
      Add checks
    </Button>
  )
}

function ChecksFallbackBody({
  modelName,
  detail,
  modelStatus,
}: {
  modelName: string
  detail: ModelChecksDetail
  modelStatus?: ModelStatus
}) {
  const pendingCount = detail.definitions.length
  const statusMeta = detail.ranAt ? `Last run ${timeAgo(detail.ranAt)}` : 'Not run yet'
  const showFix = modelNeedsFix(modelStatus, detail)

  if (detail.sidecarError !== null && pendingCount === 0) {
    return (
      <div className="mx-6 my-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-muted-foreground text-xs tabular-nums">{statusMeta}</span>
          {showFix && <FixModelWithAgentButton model={modelName} />}
        </div>
        <ChecksNotices modelName={modelName} detail={detail} modelStatus={modelStatus} />
      </div>
    )
  }

  return (
    <div className="mx-6 my-4 flex min-h-0 flex-1 flex-col gap-3">
      <ChecksNotices modelName={modelName} detail={detail} modelStatus={modelStatus} />

      <Panel className="min-h-0 flex-1">
        <PanelHeader>
          <div className="flex min-w-0 items-center gap-2">
            <ModelCheckIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="text-foreground text-xs font-medium">Checks</span>
            <span className="text-muted-foreground text-2xs tabular-nums">
              {pendingCount > 0 ? `${pendingCount} pending` : '0 checks'} · {statusMeta}
            </span>
          </div>
          {showFix && (
            <div className="ms-auto flex items-center gap-1.5">
              <FixModelWithAgentButton model={modelName} />
            </div>
          )}
        </PanelHeader>

        {pendingCount > 0 ? (
          <div className="divide-divider min-h-0 flex-1 divide-y overflow-auto">
            {detail.definitions.map((definition) => (
              <PendingDefinitionRow key={definition.id} definition={definition} />
            ))}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <ModelCheckIcon />
                </EmptyMedia>
                <EmptyTitle>No model checks yet</EmptyTitle>
                <EmptyDescription>
                  Model checks live in <code className="font-mono">models/{modelName}.json</code> and verify
                  rows before a rebuild replaces the live table.
                </EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <AddChecksButton modelName={modelName} />
              </EmptyContent>
            </Empty>
          </div>
        )}
      </Panel>
    </div>
  )
}

const SKELETON_DELAY_MS = 150

function ModelChecksSkeleton() {
  const show = useDelayedFlag(true, SKELETON_DELAY_MS)
  if (!show) return null
  return (
    <div className="mx-6 my-4 flex min-h-0 flex-1 flex-col gap-3">
      <Skeleton className="h-10 w-full" />
      <Skeleton className="min-h-56 flex-1" />
    </div>
  )
}

export function ModelChecksPanel({
  modelName,
  modelStatus,
}: {
  modelName: string
  modelStatus?: ModelStatus
}) {
  const query = useQuery({
    queryKey: queryKeys.modelChecks.one(modelName),
    queryFn: () => client.models.modelChecks(modelName),
  })
  if (query.error) {
    return (
      <div className="mx-6 my-4">
        <Alert variant="destructive" role="alert">
          <WarningIcon />
          <AlertDescription>{query.error.message}</AlertDescription>
        </Alert>
      </div>
    )
  }
  if (!query.data) return <ModelChecksSkeleton />
  if (query.data.checks.length === 0) {
    return <ChecksFallbackBody modelName={modelName} detail={query.data} modelStatus={modelStatus} />
  }
  return <ChecksMasterDetail modelName={modelName} detail={query.data} modelStatus={modelStatus} />
}
