import type { QueryProfileOperator, QueryProfileSummary, SqlLintWarning } from '@etlo/engine'
import { ChevronDownIcon, ChevronRightIcon, LightbulbIcon, XIcon } from 'lucide-react'
import { MetricsIcon, WarningIcon } from '~/components/icons'
import { PanelNotice } from '~/components/panel-notice'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { FOCUS_RING } from '~/components/ui/focus'
import { ItemRow } from '~/components/ui/item'
import { Panel } from '~/components/ui/panel'
import { Progress } from '~/components/ui/progress'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  describeRowGroupPruning,
  formatDurationMs,
  formatOperatorShare,
  formatRowCount,
  formatWarningCount,
  hasDiagnosticsContent,
  hasProfileAlerts,
  operatorDisplayName,
  profileAlerts,
  topProfileOperators,
  type ProfileAlert,
  type QueryProfileState,
} from '~/features/data/sql/sql-diagnostics-model'
import { formatBytes } from '~/lib/format'
import { createToggleStore } from '~/lib/store'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'

interface SqlDiagnosticsPanelProps {
  warnings: readonly SqlLintWarning[]
  profileState: QueryProfileState
  lintLoading?: boolean
  onDismissProfile?: () => void
  surface?: 'standalone' | 'attached'
  className?: string
}

function WarningChevron({ open, className }: { open: boolean; className?: string }) {
  const Icon = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <Icon
      className={cn(
        'text-muted-foreground group-hover:text-foreground group-hover/item-row:text-foreground size-3.5 shrink-0 transition-colors',
        className,
      )}
    />
  )
}

function LintWarningRow({ warning }: { warning: SqlLintWarning }) {
  return (
    <div className="grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2 px-4 py-2">
      <div className="col-start-2 flex min-w-0 flex-col gap-1">
        <div className="flex items-baseline justify-between gap-3">
          <p className="text-foreground text-xs leading-snug">{warning.message}</p>
          <span className="text-muted-foreground shrink-0 font-mono text-xs">{warning.code}</span>
        </div>
        {warning.fix !== '' && <p className="text-muted-foreground text-xs leading-relaxed">{warning.fix}</p>}
      </div>
    </div>
  )
}

function SingleLintWarningSection({ warning, loading }: { warning: SqlLintWarning; loading: boolean }) {
  const store = useLocalStore(createToggleStore)
  const open = useStore(store)

  if (warning.fix === '') {
    return (
      <div
        data-slot="sql-lint-warnings"
        className="grid grid-cols-[0.875rem_minmax(0,1fr)_auto] items-start gap-x-2 px-4 py-2"
      >
        <LightbulbIcon className="text-muted-foreground mt-px size-3.5" />
        <span className="text-foreground min-w-0 text-xs leading-snug">{warning.message}</span>
        <span className="flex items-center gap-2">
          <span className="text-muted-foreground font-mono text-xs">{warning.code}</span>
          {loading && <Spinner className="text-muted-foreground size-3" />}
        </span>
      </div>
    )
  }

  return (
    <div data-slot="sql-lint-warnings">
      <Collapsible open={open} onOpenChange={store.setOpen}>
        <CollapsibleTrigger
          className={cn(
            'group grid w-full grid-cols-[0.875rem_minmax(0,1fr)_auto] items-start gap-x-2 px-4 text-left focus-visible:ring-inset',
            FOCUS_RING,
            open ? 'pt-2 pb-0.5' : 'hover:bg-subtle py-2',
          )}
        >
          <LightbulbIcon className="text-muted-foreground mt-px size-3.5" />
          <span className={cn('text-foreground min-w-0 text-xs leading-snug', !open && 'truncate')}>
            {warning.message}
          </span>
          <span className="flex items-center gap-2">
            <span className="text-muted-foreground font-mono text-xs">{warning.code}</span>
            {loading && <Spinner className="text-muted-foreground size-3" />}
            <WarningChevron open={open} />
          </span>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2 px-4 pt-0.5 pb-2">
            <p className="text-muted-foreground col-start-2 text-xs leading-relaxed">{warning.fix}</p>
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

function MultiLintWarningsSection({
  warnings,
  loading,
}: {
  warnings: readonly SqlLintWarning[]
  loading: boolean
}) {
  const store = useLocalStore(createToggleStore)
  const open = useStore(store)
  const first = warnings[0]

  return (
    <div data-slot="sql-lint-warnings">
      <Collapsible open={open} onOpenChange={store.setOpen}>
        <CollapsibleTrigger
          render={<ItemRow flush size="row" aria-label={formatWarningCount(warnings.length)} />}
        >
          <LightbulbIcon className="text-muted-foreground shrink-0" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="text-foreground shrink-0 text-xs font-medium tabular-nums">
              {formatWarningCount(warnings.length)}
            </span>
            {!open && first && (
              <>
                <span aria-hidden="true" className="text-faint-foreground text-xs">
                  ·
                </span>
                <span className="text-muted-foreground min-w-0 truncate text-xs">{first.message}</span>
              </>
            )}
          </span>
          {loading && <Spinner className="text-muted-foreground size-3" />}
          <WarningChevron open={open} />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="divide-divider border-divider divide-y border-t">
            {warnings.map((warning, index) => (
              <LintWarningRow key={`${warning.code}:${warning.where}:${index}`} warning={warning} />
            ))}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

function SqlLintWarningsSection({
  warnings,
  loading,
}: {
  warnings: readonly SqlLintWarning[]
  loading: boolean
}) {
  const first = warnings[0]
  if (!first) return null
  if (warnings.length === 1) return <SingleLintWarningSection warning={first} loading={loading} />
  return <MultiLintWarningsSection warnings={warnings} loading={loading} />
}

function MetricDot() {
  return (
    <span aria-hidden="true" className="text-faint-foreground text-xs">
      ·
    </span>
  )
}

function InlineMetric({ label, value }: { label?: string; value: string }) {
  return (
    <span className="inline-flex items-baseline gap-1 text-xs">
      {label && <span className="text-muted-foreground">{label}</span>}
      <span className="text-foreground tabular-nums">{value}</span>
    </span>
  )
}

function InlineProfileAlert({ alert }: { alert: ProfileAlert }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge variant={alert.tone === 'destructive' ? 'destructive' : 'warning'} className="tabular-nums">
            <WarningIcon />
            {alert.label}
          </Badge>
        }
      />
      <TooltipContent className="max-w-xs">{alert.summary}</TooltipContent>
    </Tooltip>
  )
}

function OperatorDetailText({ detail }: { detail: string }) {
  if (detail === '') return null
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span className="text-muted-foreground min-w-0 truncate font-mono text-xs">{detail}</span>}
      />
      <TooltipContent className="max-w-sm font-mono text-2xs">{detail}</TooltipContent>
    </Tooltip>
  )
}

function OperatorTimingRow({ operator }: { operator: QueryProfileOperator }) {
  const name = operatorDisplayName(operator)
  const share = formatOperatorShare(operator.pctOfTotal)
  const widthPct = Math.max(4, Math.min(100, Math.round(operator.pctOfTotal)))

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_3.5rem_3.75rem_2.5rem] items-center gap-2 py-0.5">
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="text-foreground shrink-0 font-mono text-xs">{name}</span>
        <OperatorDetailText detail={operator.detail} />
      </div>
      <Progress value={widthPct} aria-label={`${name} share of query time`} />
      <span className="text-muted-foreground text-right text-xs tabular-nums">
        {formatDurationMs(operator.timingMs)}
      </span>
      <span className="text-foreground text-right text-xs tabular-nums">{share}</span>
    </div>
  )
}

function QueryProfileSection({
  profile,
  loading,
  onDismiss,
}: {
  profile: QueryProfileSummary
  loading: boolean
  onDismiss?: () => void
}) {
  const pruning = describeRowGroupPruning(profile)
  const alerts = hasProfileAlerts(profile) ? profileAlerts(profile) : []
  const operators = topProfileOperators(profile)

  return (
    <div data-slot="sql-query-profile" className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2">
        <MetricsIcon className="text-muted-foreground size-3.5 shrink-0" />
        <InlineMetric label="Total" value={formatDurationMs(profile.totalTimeMs)} />
        <MetricDot />
        <InlineMetric label="CPU" value={formatDurationMs(profile.cpuTimeMs)} />
        <MetricDot />
        <InlineMetric label="Mem" value={formatBytes(profile.peakBufferMemoryBytes)} />
        {profile.rowsScanned > 0 && (
          <>
            <MetricDot />
            <InlineMetric value={`${formatRowCount(profile.rowsScanned)} rows`} />
          </>
        )}
        {pruning.kind === 'measured' && (
          <>
            <MetricDot />
            <InlineMetric label="Row groups" value={pruning.label} />
          </>
        )}
        {alerts.map((alert) => (
          <InlineProfileAlert key={alert.kind} alert={alert} />
        ))}
        <div className="ms-auto flex items-center gap-1">
          {loading && <Spinner className="text-muted-foreground size-3" />}
          {onDismiss && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Dismiss query profile"
              tooltip="Dismiss"
              onClick={onDismiss}
            >
              <XIcon />
            </Button>
          )}
        </div>
      </div>

      {operators.length > 0 && (
        <div className="border-divider grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2 border-t px-4 py-2">
          <div className="col-start-2 flex flex-col gap-0.5">
            {operators.map((operator, index) => (
              <OperatorTimingRow key={`${operator.name}:${operator.type}:${index}`} operator={operator} />
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function QueryProfileLoadingRow() {
  return (
    <div className="flex items-center gap-2 px-4 py-2">
      <Spinner className="text-muted-foreground size-3" />
      <span className="text-muted-foreground text-xs">Profiling query…</span>
    </div>
  )
}

function ProfileErrorNotice({ message, attached }: { message: string; attached: boolean }) {
  if (attached) {
    return (
      <PanelNotice tone="error" icon={<WarningIcon />}>
        {message}
      </PanelNotice>
    )
  }
  return (
    <Alert variant="destructive" role="alert">
      <WarningIcon />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

export function SqlProfileButton({
  disabled,
  loading,
  onClick,
}: {
  disabled: boolean
  loading: boolean
  onClick: () => void
}) {
  return (
    <Button variant="outline" disabled={disabled} pending={loading} onClick={onClick}>
      <MetricsIcon data-icon="inline-start" />
      Profile
    </Button>
  )
}

function DiagnosticsRows({
  warnings,
  profileState,
  lintLoading,
  onDismissProfile,
}: {
  warnings: readonly SqlLintWarning[]
  profileState: QueryProfileState
  lintLoading: boolean
  onDismissProfile?: () => void
}) {
  return (
    <>
      <SqlLintWarningsSection warnings={warnings} loading={lintLoading} />
      {profileState.kind === 'ready' && (
        <QueryProfileSection
          profile={profileState.profile}
          loading={profileState.refreshing}
          onDismiss={onDismissProfile}
        />
      )}
      {profileState.kind === 'loading' && <QueryProfileLoadingRow />}
    </>
  )
}

export function SqlDiagnosticsPanel({
  warnings,
  profileState,
  lintLoading = false,
  onDismissProfile,
  surface = 'standalone',
  className,
}: SqlDiagnosticsPanelProps) {
  const showStrip = hasDiagnosticsContent(warnings, profileState)
  const errorMessage = profileState.kind === 'error' ? profileState.message : null
  if (!showStrip && errorMessage === null) return null

  const rows = (
    <DiagnosticsRows
      warnings={warnings}
      profileState={profileState}
      lintLoading={lintLoading}
      onDismissProfile={onDismissProfile}
    />
  )

  if (surface === 'attached') {
    return (
      <div
        data-slot="sql-diagnostics-panel"
        className={cn('divide-divider border-divider divide-y border-t', className)}
      >
        {errorMessage !== null && <ProfileErrorNotice message={errorMessage} attached />}
        {rows}
      </div>
    )
  }

  return (
    <div data-slot="sql-diagnostics-panel" className={cn('flex flex-col gap-2', className)}>
      {errorMessage !== null && <ProfileErrorNotice message={errorMessage} attached={false} />}
      {showStrip && <Panel className="divide-divider divide-y">{rows}</Panel>}
    </div>
  )
}
