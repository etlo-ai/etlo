import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { RefreshCwIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FieldError } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { toast } from '~/components/ui/toast'
import { addressTyped, canConnect, engineAddressReducer } from '~/features/settings/engine-address-reducer'
import { NoneNearby } from '~/features/settings/none-nearby'
import { arrangeRemoteEngines, type NearbyEntry } from '~/features/settings/remote-engine-list'
import { NearbyRow, RecentRow } from '~/features/settings/remote-engine-row'
import { SettingsGroup } from '~/features/settings/settings-row'
import type { DesktopBridge } from '~/lib/desktop'
import { useEffectStore, useMount, useSelector } from '~/lib/effect-store'
import { shortcutText } from '~/lib/keys'
import { queryKeys } from '~/lib/query-keys'

function useDiscoveredEngines(bridge: DesktopBridge) {
  const queryClient = useQueryClient()
  const engines = useQuery({ queryKey: queryKeys.discovery, queryFn: () => bridge.discovery.list() })
  useMount(() => bridge.discovery.onChanged((next) => queryClient.setQueryData(queryKeys.discovery, next)))
  return engines
}

export function RemoteEnginesGroup({ bridge }: { bridge: DesktopBridge }) {
  const queryClient = useQueryClient()
  const connections = useQuery({ queryKey: queryKeys.connections, queryFn: () => bridge.connections.list() })
  const discovered = useDiscoveredEngines(bridge)
  const tailscale = useQuery({ queryKey: queryKeys.tailscale, queryFn: () => bridge.tailscale.status() })
  const store = useEffectStore(engineAddressReducer, () => '', {})
  const { dispatch } = store
  const address = useSelector(store, addressTyped)
  const refreshConnections = () => void queryClient.invalidateQueries({ queryKey: queryKeys.connections })

  const connect = useMutation({
    mutationFn: (url: string) => bridge.connections.open(url),
    onSuccess: refreshConnections,
    onError: (error) => toast({ title: "Couldn't connect", description: error.message, type: 'error' }),
  })
  const connectAddress = useMutation({
    mutationFn: () => bridge.connections.open(address),
    onSuccess: refreshConnections,
  })
  const forget = useMutation({
    mutationFn: (url: string) => bridge.connections.remove(url),
    onSuccess: refreshConnections,
    onError: (error) =>
      toast({ title: "Couldn't forget the engine", description: error.message, type: 'error' }),
  })
  const busy = connect.isPending || connectAddress.isPending
  const scanning = discovered.isFetching || tailscale.isFetching
  const { recent, nearby } = arrangeRemoteEngines(connections.data ?? [], discovered.data, tailscale.data)

  function rescan() {
    void queryClient.invalidateQueries({ queryKey: queryKeys.discovery })
    void queryClient.invalidateQueries({ queryKey: queryKeys.tailscale })
  }

  function connectNearby(entry: NearbyEntry) {
    connect.mutate(entry.url, {
      onError: () => dispatch({ type: 'nearby-connect-failed', url: entry.url, guessed: entry.guessed }),
    })
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    if (!canConnect(address)) return
    connectAddress.mutate(undefined, { onSuccess: () => dispatch({ type: 'address-connected' }) })
  }

  const refresh = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Look for engines nearby again"
      tooltip="Look again"
      pending={scanning}
      onClick={rescan}
    >
      <RefreshCwIcon />
    </Button>
  )

  return (
    <SettingsGroup
      title="Remote engines"
      action={refresh}
      note={`Opens in this window with your remote account. Press ${shortcutText('Shift-Mod-D')} or use the account menu to disconnect.`}
    >
      {recent.map((entry) => (
        <RecentRow
          key={entry.connection.url}
          entry={entry}
          busy={busy}
          forgetting={forget.isPending}
          onConnect={() => connect.mutate(entry.connection.url)}
          onForget={() => forget.mutate(entry.connection.url)}
        />
      ))}
      {nearby.map((entry) => (
        <NearbyRow key={entry.url} entry={entry} busy={busy} onConnect={() => connectNearby(entry)} />
      ))}
      {nearby.length === 0 && (
        <NoneNearby
          scanning={scanning || !discovered.data}
          others={recent.length > 0}
          tailscale={tailscale.data}
          onRescan={rescan}
        />
      )}
      <form className="flex flex-col gap-2 px-6 py-4" onSubmit={onSubmit}>
        <div className="flex items-center gap-2">
          <Input
            aria-label="Engine address"
            placeholder="http://mac-mini.tail1234.ts.net:4323"
            value={address}
            onChange={(event) => dispatch({ type: 'address-typed', address: event.target.value })}
          />
          <Button type="submit" pending={connectAddress.isPending} disabled={!canConnect(address) || busy}>
            Connect
          </Button>
        </div>
        {connectAddress.error && <FieldError>{connectAddress.error.message}</FieldError>}
      </form>
    </SettingsGroup>
  )
}
