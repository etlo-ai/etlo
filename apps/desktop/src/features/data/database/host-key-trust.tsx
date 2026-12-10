import { cn } from '~/lib/cn'
import { FingerprintIcon } from 'lucide-react'
import { WarningIcon } from '~/components/icons'
import { TrustScreen } from '~/components/trust-screen'
import { Button } from '~/components/ui/button'
import type { ConnectionTest } from '~/lib/engine'

export type HostKeySeen = Extract<ConnectionTest, { status: 'key-to-accept' }>['hostKey']

function Fingerprint({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-muted-foreground">{label}</span>
      <code className="bg-muted rounded px-1.5 py-1 font-mono text-2xs break-all select-text">{value}</code>
    </div>
  )
}

export function HostKeyTrust({
  hostKey,
  pending,
  onAccept,
}: {
  hostKey: HostKeySeen
  pending: boolean
  onAccept: (hostKey: HostKeySeen) => void
}) {
  const changed = hostKey.accepted !== null
  return (
    <div
      className={cn('flex flex-col gap-2 rounded-md border px-3 py-2', changed && 'border-destructive/40')}
    >
      <TrustScreen kind="accept-host-key" />
      <p className="flex items-start gap-2 font-medium">
        {changed ? (
          <WarningIcon className="text-destructive-foreground mt-px size-3.5 shrink-0" />
        ) : (
          <FingerprintIcon className="mt-px size-3.5 shrink-0" />
        )}
        {changed
          ? `The key of the bastion ${hostKey.host} changed`
          : `Is this the key of your bastion ${hostKey.host}?`}
      </p>
      <span className="text-muted-foreground">
        {changed
          ? 'Accept the new key only if whoever runs the bastion replaced it. If not, someone may be between this computer and the bastion: nothing is sent until you accept.'
          : 'Compare it with the fingerprint whoever runs the bastion gives you (ssh-keygen -lf on its host key). Etlo checks it on every connection from now on.'}
      </span>
      {changed && hostKey.accepted && <Fingerprint label="Accepted before" value={hostKey.accepted} />}
      <Fingerprint label={changed ? 'Shown now' : 'SHA-256 fingerprint'} value={hostKey.fingerprint} />
      <Button
        type="button"
        size="sm"
        variant={changed ? 'destructive' : 'default'}
        className="self-start"
        pending={pending}
        onClick={() => onAccept(hostKey)}
      >
        {changed ? 'Accept the new key' : 'Accept this key'}
      </Button>
    </div>
  )
}
