import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { toast } from '~/components/ui/toast'
import { RemoteEnginesGroup } from '~/features/settings/remote-engines-group'
import { SettingsGroup, SettingsRow, SettingsRowActions } from '~/features/settings/settings-row'
import { setupFollowsSharing } from '~/features/settings/sharing-change'
import { useVersion, version } from '~/lib/auth'
import {
  desktop,
  type DesktopBridge,
  type SharingRequest,
  type SharingState,
  type TailscaleStatus,
} from '~/lib/desktop'
import { queryKeys } from '~/lib/query-keys'
import { openSetup } from '~/lib/setup-flow'

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast({ title: 'Copied', description: text, type: 'success' })
  } catch (error) {
    toast({ title: "Couldn't copy", description: (error as Error).message, type: 'error' })
  }
}

function tailnetDescription(tailscale: TailscaleStatus | undefined) {
  if (!tailscale) return 'Looking for Tailscale…'
  if (!tailscale.installed) return 'Needs Tailscale on this machine and on your colleagues’.'
  if (!tailscale.self) return 'Tailscale is installed but not connected. Connect it to share this way.'
  return 'Encrypted end to end. Works from anywhere your colleagues’ devices are on the tailnet.'
}

function sharedTitle(state: SharingState) {
  if (state.scope === 'tailnet') return 'Sharing on your tailnet'
  return 'Sharing on this network (unencrypted)'
}

function urlDescription(state: SharingState) {
  if (state.encrypted) return 'Tailnet · encrypted'
  return 'This network · unencrypted'
}

function SharingOffGroup({
  tailscale,
  busy,
  onEnable,
}: {
  tailscale: TailscaleStatus | undefined
  busy: boolean
  onEnable: (scope: 'tailnet' | 'lan') => void
}) {
  const tailnetReady = tailscale?.self !== undefined
  return (
    <SettingsGroup
      title="Sharing"
      note="Let colleagues connect from their own computers with invited accounts."
    >
      <SettingsRow title="Share on my tailnet" description={tailnetDescription(tailscale)}>
        <Button
          variant={tailnetReady ? 'default' : 'outline'}
          disabled={busy || !tailnetReady}
          onClick={() => onEnable('tailnet')}
        >
          Share on tailnet
        </Button>
      </SettingsRow>
      <SettingsRow
        title="Share on this network (unencrypted)"
        description="Anyone on the network can read the traffic. Only on a network you trust."
      >
        <Button
          variant={tailnetReady ? 'outline' : 'default'}
          disabled={busy}
          onClick={() => onEnable('lan')}
        >
          Share on network
        </Button>
      </SettingsRow>
    </SettingsGroup>
  )
}

function SharingActiveGroup({
  state,
  needsOwner,
  busy,
  restarting,
  onStop,
}: {
  state: SharingState
  needsOwner: boolean
  busy: boolean
  restarting: boolean
  onStop: () => void
}) {
  const stop = (
    <Button variant="outline" disabled={busy} onClick={onStop}>
      Stop sharing
    </Button>
  )
  return (
    <SettingsGroup
      title="Sharing"
      note={
        state.encrypted
          ? 'Only devices on your tailnet can connect; traffic is encrypted.'
          : 'Listens on this network unencrypted, with sign-in required.'
      }
    >
      {needsOwner ? (
        <SettingsRow
          title="Finish setting up sharing"
          description="The engine has no owner account yet, so nobody can sign in. Create yours to finish."
        >
          <SettingsRowActions>
            {stop}
            <Button disabled={busy} onClick={openSetup}>
              Finish setting up
            </Button>
          </SettingsRowActions>
        </SettingsRow>
      ) : (
        <SettingsRow
          title={sharedTitle(state)}
          description={restarting ? 'Restarting the engine…' : 'Give colleagues one of the addresses below.'}
        >
          {stop}
        </SettingsRow>
      )}
      {state.urls.map((url) => (
        <SettingsRow
          key={url}
          title={<span className="font-mono text-xs">{url}</span>}
          description={urlDescription(state)}
        >
          <Button variant="ghost" onClick={() => void copy(url)}>
            Copy
          </Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  )
}

function SharingGroup({ bridge }: { bridge: DesktopBridge }) {
  const queryClient = useQueryClient()
  const sharing = useQuery({ queryKey: queryKeys.sharing, queryFn: () => bridge.sharing.get() })
  const tailscale = useQuery({ queryKey: queryKeys.tailscale, queryFn: () => bridge.tailscale.status() })
  const engineVersion = useVersion()
  const change = useMutation({
    mutationFn: (request: SharingRequest) => bridge.sharing.set(request),
    onSuccess: async (_result, request) => {
      const next = await queryClient.fetchQuery({ queryKey: queryKeys.version, queryFn: version })
      if (setupFollowsSharing(request, next)) openSetup()
    },
    onError: (error) =>
      toast({ title: "Couldn't change sharing", description: error.message, type: 'error' }),
  })
  const busy = change.isPending || sharing.isPending

  if (!sharing.data?.enabled) {
    return (
      <SharingOffGroup
        tailscale={tailscale.data}
        busy={busy}
        onEnable={(scope) => change.mutate({ enabled: true, scope })}
      />
    )
  }

  return (
    <SharingActiveGroup
      state={sharing.data}
      needsOwner={engineVersion.data?.setup === true}
      busy={busy}
      restarting={change.isPending}
      onStop={() => change.mutate({ enabled: false })}
    />
  )
}

export function SharingSection() {
  if (!desktop) return null
  return (
    <>
      <SharingGroup bridge={desktop} />
      <RemoteEnginesGroup bridge={desktop} />
    </>
  )
}
