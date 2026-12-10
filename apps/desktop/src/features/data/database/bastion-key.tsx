import { useMutation } from '@tanstack/react-query'
import { CheckIcon, FingerprintIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FieldError } from '~/components/ui/field'
import { toast } from '~/components/ui/toast'
import { client, type SourceOverview } from '~/lib/engine'
import { HostKeyTrust, type HostKeySeen } from './host-key-trust'

export function BastionKey({ source }: { source: SourceOverview }) {
  const check = useMutation({
    mutationFn: () => client.sources.test({ connector: source.connector, source: source.id, config: {} }),
  })
  const accept = useMutation({
    mutationFn: ({ host, fingerprint }: HostKeySeen) =>
      client.sources.edit(source.id, { config: {}, acceptedHostKeys: { [host]: fingerprint } }),
    onSuccess: () => {
      toast({
        title: `Accepted the bastion's key for ${source.name}. Syncs connect again.`,
        type: 'success',
      })
    },
  })
  const tested = check.data
  return (
    <div className="mx-6 mb-6 flex flex-col gap-2 rounded-md border px-3 py-2 text-xs">
      <p className="flex items-center gap-2 font-medium">
        <FingerprintIcon className="size-3.5 shrink-0" />
        Bastion key
      </p>
      <span className="text-muted-foreground">
        Etlo checks the bastion's key on every connection and stops when it changed. Check it here to see a
        new key and accept it.
      </span>
      {accept.isSuccess ? (
        <p className="flex items-center gap-2">
          <CheckIcon className="text-success-foreground size-3.5 shrink-0" />
          Accepted the new key.
        </p>
      ) : (
        <>
          {tested?.status === 'passed' && (
            <p className="flex items-center gap-2">
              <CheckIcon className="text-success-foreground size-3.5 shrink-0" />
              The bastion showed the key you accepted, and the connection works.
            </p>
          )}
          {tested?.status === 'failed' && <FieldError>{tested.failed.message}</FieldError>}
          {tested?.status === 'key-to-accept' && (
            <HostKeyTrust
              hostKey={tested.hostKey}
              pending={accept.isPending}
              onAccept={(hostKey) => accept.mutate(hostKey)}
            />
          )}
          {check.error && <FieldError>{check.error.message}</FieldError>}
          {accept.error && <FieldError>{accept.error.message}</FieldError>}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            pending={check.isPending}
            onClick={() => check.mutate()}
          >
            Check the bastion's key
          </Button>
        </>
      )}
    </div>
  )
}
