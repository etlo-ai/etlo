import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { FieldError } from '~/components/ui/field'
import { toast } from '~/components/ui/toast'
import {
  createResyncDialogStore,
  createStreamSettingsStore,
} from '~/features/data/database/stream-settings-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type DiscoveredStream, type FormConnector, type SourceSettings } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { ResyncDialog } from '../sources/resync-dialog'
import { useSourceStreams } from '../sources/use-source-streams'
import { LiveStreamsPicker } from './live-streams-picker'
import { StreamChecklist } from './stream-checklist'
import { isStreamOn, streamSettingsFromPicks } from './stream-selection'

interface StreamSettingsProps {
  source: { id: string; name: string }
  streams: NonNullable<SourceSettings['streams']>
}

export function StreamSettings({ source, streams }: StreamSettingsProps) {
  const queryClient = useQueryClient()
  const store = useLocalStore(createStreamSettingsStore)
  const { picks } = useStore(store)
  const visibleNames = new Set(streams.map((stream) => stream.name))
  const changes = streamSettingsFromPicks(picks, visibleNames)

  const save = useMutation({
    mutationFn: () => client.sources.edit(source.id, { config: {}, streams: changes ?? {} }),
    onSuccess: async () => {
      store.resetPicks()
      await queryClient.invalidateQueries({ queryKey: queryKeys.sourceSettings(source.id) })
      toast({
        title: `Saved the streams of ${source.name}. They apply from the next sync.`,
        type: 'success',
      })
    },
  })

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        if (changes) save.mutate()
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        <StreamChecklist
          streams={streams}
          isOn={(stream) => isStreamOn(stream.name, stream.enabled, picks)}
          onToggle={(stream, checked) => {
            store.toggle(stream.name, checked, stream.enabled)
            save.reset()
          }}
          rowEnd={(stream) =>
            stream.enabled ? <ResyncStreamButton source={source} stream={stream.name} /> : null
          }
        />
      </div>
      <StreamSettingsFooter
        error={save.error?.message}
        disabled={!changes || save.isPending}
        pending={save.isPending}
      />
    </form>
  )
}

interface LiveStreamSettingsProps {
  source: { id: string; name: string }
  connector: FormConnector
  config: Record<string, unknown>
}

export function LiveStreamSettings({ source, connector, config }: LiveStreamSettingsProps) {
  const queryClient = useQueryClient()
  const store = useLocalStore(createStreamSettingsStore)
  const { picks, confirmedHosts } = useStore(store)
  const { load, retry } = useSourceStreams({
    connector,
    config,
    confirmedHosts,
    source: source.id,
  })
  const loadedStreams = load?.status === 'loaded' ? load.streams : []
  const visibleNames = new Set(loadedStreams.map((stream) => stream.name))
  const changes = load?.status === 'loaded' ? streamSettingsFromPicks(picks, visibleNames) : undefined
  const anyOn =
    loadedStreams.length === 0 ||
    loadedStreams.some((stream) => isStreamOn(stream.name, stream.enabled, picks))

  const save = useMutation({
    mutationFn: () =>
      client.sources.edit(source.id, {
        config: {},
        streams: changes ?? {},
        ...(confirmedHosts.length > 0 ? { confirmedHosts } : {}),
      }),
    onSuccess: async () => {
      store.resetPicks()
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.sourceSettings(source.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.sourceStreams.all }),
      ])
      toast({
        title: `Saved the streams of ${source.name}. They apply from the next sync.`,
        type: 'success',
      })
    },
  })

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault()
        if (changes && anyOn) save.mutate()
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        {load && (
          <LiveStreamsPicker
            load={load}
            isOn={(stream: DiscoveredStream) => isStreamOn(stream.name, stream.enabled, picks)}
            onToggle={(stream, checked) => {
              store.toggle(stream.name, checked, stream.enabled)
              save.reset()
            }}
            onConfirmHosts={store.confirmHosts}
            onRetry={retry}
            rowEnd={(stream) =>
              stream.enabled && stream.unavailable === null ? (
                <ResyncStreamButton source={source} stream={stream.name} />
              ) : null
            }
          />
        )}
      </div>
      <StreamSettingsFooter
        error={save.error?.message}
        disabled={!changes || !anyOn || save.isPending}
        pending={save.isPending}
      />
    </form>
  )
}

function StreamSettingsFooter({
  error,
  disabled,
  pending,
}: {
  error: string | undefined
  disabled: boolean
  pending: boolean
}) {
  return (
    <div className="flex flex-col gap-3 border-t px-6 py-3">
      {error && <FieldError>{error}</FieldError>}
      <div className="flex items-center gap-4">
        <p className="text-muted-foreground min-w-0 flex-1 text-xs">
          A stream turned off keeps its table; one turned back on carries on from where it stopped.
        </p>
        <Button type="submit" disabled={disabled} pending={pending}>
          Save streams
        </Button>
      </div>
    </div>
  )
}

function ResyncStreamButton({ source, stream }: { source: StreamSettingsProps['source']; stream: string }) {
  const dialog = useLocalStore(createResyncDialogStore)
  const open = useStore(dialog)
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="mr-2"
        aria-label={`Resync ${stream} from scratch`}
        onClick={dialog.open}
      >
        Resync…
      </Button>
      <ResyncDialog source={source} of={{ stream }} open={open} onOpenChange={dialog.setOpen} />
    </>
  )
}
