import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { PanelNotice } from '~/components/panel-notice'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { toast } from '~/components/ui/toast'
import {
  createEngineLimitsDraft,
  displayedLimitValue,
  evaluateLimitsDraft,
  hasCustomLimits,
} from '~/features/settings/engine-limits-store'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import { canManageMembers, served, useMe } from '~/lib/auth'
import { desktop, thisComputer, type DesktopBridge, type EngineLimitsRequest } from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, getEngine } from '~/lib/engine'
import { formatBytes, plural } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

export function EngineSection() {
  const me = useMe()
  const engine = useQuery({ queryKey: queryKeys.engine, queryFn: getEngine, staleTime: Infinity })
  const canManage = me.data !== undefined && canManageMembers(me.data.role)
  return (
    <>
      <SettingsGroup
        title="Data engine"
        note={
          served
            ? 'Served by this engine over the network.'
            : 'Syncs sources into a local database and runs every query locally.'
        }
      >
        <SettingsRow title="Runs on" description={engine.data?.url ?? 'Starting…'}>
          <SettingsValue>{served ? 'Another machine' : thisComputer}</SettingsValue>
        </SettingsRow>
        {desktop ? <EditableLimitRows bridge={desktop} /> : <ReadOnlyLimitRows />}
      </SettingsGroup>
      {canManage && <StorageGroup />}
    </>
  )
}

function ReadOnlyLimitRows() {
  const limits = useQuery({
    queryKey: queryKeys.limits,
    queryFn: client.limits,
    staleTime: Infinity,
    retry: false,
  })
  if (limits.error) {
    return <PanelNotice tone="error">Couldn't load the engine's limits. {limits.error.message}</PanelNotice>
  }
  if (!limits.data) return <SettingsRowsSkeleton rows={3} control="value" />
  const { memoryLimit, threads, maxSyncs } = limits.data
  return (
    <>
      <SettingsRow
        title="Memory"
        description="DuckDB memory limit before spilling to disk. Override with ETLO_MEMORY_LIMIT."
      >
        <SettingsValue>{memoryLimit}</SettingsValue>
      </SettingsRow>
      <SettingsRow title="Threads" description="CPU threads for DuckDB. Override with ETLO_THREADS.">
        <SettingsValue>{threads}</SettingsValue>
      </SettingsRow>
      <SettingsRow
        title="Syncs at once"
        description="Extra syncs wait in a queue. Override with ETLO_MAX_SYNCS."
      >
        <SettingsValue>{maxSyncs}</SettingsValue>
      </SettingsRow>
    </>
  )
}

function LimitFieldRow({
  title,
  ariaLabel,
  envNote,
  rangeNote,
  envLocked,
  placeholder,
  value,
  disabled,
  onChange,
}: {
  title: string
  ariaLabel: string
  envNote: string
  rangeNote: string
  envLocked: boolean
  placeholder: string
  value: string
  disabled: boolean
  onChange: (value: string) => void
}) {
  return (
    <SettingsRow title={title} description={envLocked ? envNote : rangeNote}>
      <Input
        aria-label={ariaLabel}
        inputMode="numeric"
        className="w-36"
        placeholder={placeholder}
        value={value}
        disabled={disabled || envLocked}
        onChange={(event) => onChange(event.target.value)}
      />
    </SettingsRow>
  )
}

function LimitsActionsRow({
  evaluated,
  custom,
  pending,
  onReset,
}: {
  evaluated: ReturnType<typeof evaluateLimitsDraft>
  custom: boolean
  pending: boolean
  onReset: () => void
}) {
  if (evaluated.ok && !evaluated.dirty && !custom) return null
  const description = !evaluated.ok ? (
    <span className="text-destructive-foreground">{evaluated.problem}</span>
  ) : evaluated.dirty ? (
    'Restarts the local engine.'
  ) : (
    'Using custom limits.'
  )
  return (
    <SettingsRow title="Apply limits" description={description}>
      <SettingsRowActions>
        {custom && (
          <Button type="button" variant="outline" disabled={pending} onClick={onReset}>
            Reset to auto
          </Button>
        )}
        {evaluated.ok && evaluated.dirty && (
          <Button type="submit" pending={pending}>
            Save & restart
          </Button>
        )}
      </SettingsRowActions>
    </SettingsRow>
  )
}

function EditableLimitRows({ bridge }: { bridge: DesktopBridge }) {
  const queryClient = useQueryClient()
  const draftStore = useLocalStore(createEngineLimitsDraft)
  const draft = useStore(draftStore)
  const config = useQuery({
    queryKey: queryKeys.engineLimitsConfig,
    queryFn: () => bridge.engineLimits.get(),
  })
  const running = useQuery({
    queryKey: queryKeys.limits,
    queryFn: client.limits,
    staleTime: Infinity,
    retry: false,
  })
  const save = useMutation({
    mutationFn: (request: EngineLimitsRequest) => bridge.engineLimits.set(request),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.engineLimitsConfig, next)
      void queryClient.invalidateQueries({ queryKey: queryKeys.limits })
      draftStore.reset()
      toast({
        title: 'Engine limits updated',
        description: 'The local engine restarted with the new limits.',
        type: 'success',
      })
    },
    onError: (error) =>
      toast({ title: "Couldn't update engine limits", description: error.message, type: 'error' }),
  })

  if (config.error) {
    return <PanelNotice tone="error">Couldn't load the engine's limits. {config.error.message}</PanelNotice>
  }
  if (!config.data) return <SettingsRowsSkeleton rows={3} control="field" />

  const state = config.data
  const evaluated = evaluateLimitsDraft(draft, state)
  const custom = hasCustomLimits(state)

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!evaluated.ok || !evaluated.dirty || save.isPending) return
    save.mutate(evaluated.request)
  }

  return (
    <form onSubmit={onSubmit} className="contents">
      <LimitFieldRow
        title="Memory (MiB)"
        ariaLabel="Memory limit in MiB"
        envLocked={state.envOverrides.memoryLimit}
        envNote={`Set by ETLO_MEMORY_LIMIT (${running.data?.memoryLimit ?? 'active'}).`}
        rangeNote={`DuckDB limit (${state.bounds.minMemoryMiB}–${state.bounds.maxMemoryMiB} MiB). Blank for auto (${state.defaults.memoryLimitMiB}).`}
        placeholder={`Auto (${state.defaults.memoryLimitMiB})`}
        value={displayedLimitValue(draft.memoryLimitMiB, state.overrides.memoryLimitMiB)}
        disabled={save.isPending}
        onChange={draftStore.setMemory}
      />
      <LimitFieldRow
        title="Threads"
        ariaLabel="DuckDB threads"
        envLocked={state.envOverrides.threads}
        envNote={`Set by ETLO_THREADS (${running.data?.threads ?? 'active'}).`}
        rangeNote={`DuckDB CPU threads (${state.bounds.minThreads}–${state.bounds.maxThreads}). Blank for auto (${state.defaults.threads}).`}
        placeholder={`Auto (${state.defaults.threads})`}
        value={displayedLimitValue(draft.threads, state.overrides.threads)}
        disabled={save.isPending}
        onChange={draftStore.setThreads}
      />
      <LimitFieldRow
        title="Syncs at once"
        ariaLabel="Syncs at once"
        envLocked={state.envOverrides.maxSyncs}
        envNote={`Set by ETLO_MAX_SYNCS (${running.data?.maxSyncs ?? 'active'}).`}
        rangeNote={`Parallel syncs (${state.bounds.minMaxSyncs}–${state.bounds.maxMaxSyncs}). Blank for auto (${state.defaults.maxSyncs}).`}
        placeholder={`Auto (${state.defaults.maxSyncs})`}
        value={displayedLimitValue(draft.maxSyncs, state.overrides.maxSyncs)}
        disabled={save.isPending}
        onChange={draftStore.setMaxSyncs}
      />
      <LimitsActionsRow
        evaluated={evaluated}
        custom={custom}
        pending={save.isPending}
        onReset={() => save.mutate({ memoryLimitMiB: null, threads: null, maxSyncs: null })}
      />
    </form>
  )
}

function StorageGroup() {
  const queryClient = useQueryClient()
  const storage = useQuery({
    queryKey: queryKeys.engineStorage,
    queryFn: client.engineStorage.get,
    staleTime: 0,
  })
  const compact = useMutation({
    mutationFn: client.engineStorage.compact,
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.engineStorage })
      if (result.status === 'compacted') {
        toast({
          title: 'Warehouse compacted',
          description:
            result.reclaimedBytes > 0
              ? `Reclaimed ${formatBytes(result.reclaimedBytes)} (${formatBytes(result.bytesAfter)} on disk).`
              : `Warehouse is already compact (${formatBytes(result.bytesAfter)} on disk).`,
          type: 'success',
        })
      } else {
        toast({
          title: 'Compaction skipped',
          description:
            result.reason === 'busy'
              ? 'Wait for active syncs and queries to finish, then try again.'
              : `Compaction could not run (${result.reason}).`,
          type: 'info',
        })
      }
    },
    onError: (error) =>
      toast({ title: "Couldn't compact warehouse", description: error.message, type: 'error' }),
  })
  const clearCache = useMutation({
    mutationFn: client.engineStorage.clearCache,
    onSuccess: ({ cleared }) => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.engineStorage })
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.all })
      toast({
        title: 'Query cache cleared',
        description:
          cleared > 0 ? `Removed ${plural(cleared, 'cached result')}.` : 'The query cache was already empty.',
        type: 'success',
      })
    },
    onError: (error) =>
      toast({ title: "Couldn't clear query cache", description: error.message, type: 'error' }),
  })

  return (
    <SettingsGroup title="Storage & maintenance" note="Disk usage and cache for this workspace.">
      {storage.error ? (
        <PanelNotice tone="error">Couldn't load storage usage. {storage.error.message}</PanelNotice>
      ) : !storage.data ? (
        <SettingsRowsSkeleton rows={2} control="field" />
      ) : (
        <>
          <SettingsRow
            title="Warehouse"
            description={
              storage.data.warehouse.freeBytes > 0
                ? `${formatBytes(storage.data.warehouse.fileBytes)} on disk · ${formatBytes(storage.data.warehouse.freeBytes)} reclaimable.`
                : `${formatBytes(storage.data.warehouse.fileBytes)} on disk.`
            }
          >
            <Button variant="outline" pending={compact.isPending} onClick={() => compact.mutate()}>
              Compact warehouse
            </Button>
          </SettingsRow>
          <SettingsRow
            title="Query cache"
            description={`${plural(storage.data.widgetCache.entries, 'cached result')} (${formatBytes(storage.data.widgetCache.bytes)}) · meta.sqlite ${formatBytes(storage.data.metaBytes)}.`}
          >
            <Button
              variant="outline"
              disabled={storage.data.widgetCache.entries === 0}
              pending={clearCache.isPending}
              onClick={() => clearCache.mutate()}
            >
              Clear cache
            </Button>
          </SettingsRow>
        </>
      )}
    </SettingsGroup>
  )
}
