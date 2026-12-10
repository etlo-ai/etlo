import type { ReactNode } from 'react'
import { CheckIcon, GlobeIcon, LockIcon } from 'lucide-react'
import { WarningIcon } from '~/components/icons'
import { TrustScreen } from '~/components/trust-screen'
import { Badge } from '~/components/ui/badge'
import { FieldDescription, FieldError } from '~/components/ui/field'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import type { SourceAccount } from '~/lib/engine'
import type { Problem } from './field-options'

export function ConnectedAs({ label }: { label: string }) {
  return (
    <FieldDescription className="flex items-center gap-1">
      <CheckIcon className="size-3" />
      Connected as <span className="text-foreground font-medium">{label}</span>
    </FieldDescription>
  )
}

export interface CredentialStanding {
  checking: boolean
  account: SourceAccount | undefined
  problem: Problem | undefined
}

export function CredentialIcon({ checking, problem, account }: CredentialStanding) {
  if (checking) return <Spinner className="size-3.5" />
  if (problem) {
    return (
      <Tooltip>
        <TooltipTrigger render={<span className="inline-flex" />}>
          <WarningIcon className="text-destructive-foreground size-3.5" />
        </TooltipTrigger>
        <TooltipContent side="bottom" align="end" className="max-w-sm flex-col items-start gap-1">
          <span>{problem.message}</span>
          {problem.detail && <span className="font-mono text-2xs break-all">{problem.detail}</span>}
        </TooltipContent>
      </Tooltip>
    )
  }
  if (account) return <CheckIcon className="size-3.5" />
  return <span className="size-3.5" />
}

export function SecretNote({ checking, problem, account }: CredentialStanding) {
  if (!checking && problem) {
    return <FieldError>{problem.message}</FieldError>
  }
  if (!checking && account) return <ConnectedAs label={account.label} />
  return (
    <FieldDescription className="flex items-center gap-1">
      <LockIcon className="size-3" />
      Kept in your keychain
    </FieldDescription>
  )
}

export function OptionalBadge() {
  return <Badge variant="outline">Optional</Badge>
}

export function HostsLine({ hosts, children }: { hosts: string[]; children?: ReactNode }) {
  if (hosts.length === 0) return null
  return (
    <FieldDescription className="flex items-center gap-1.5">
      <TrustScreen kind="confirm-host" />
      <GlobeIcon className="size-3 shrink-0" />
      <span className="min-w-0 flex-1">
        Requests and credentials go to <span className="text-foreground font-mono">{hosts.join(', ')}</span>
      </span>
      {children}
    </FieldDescription>
  )
}

export function ProblemNote({ problem }: { problem: Problem }) {
  return (
    <div className="flex flex-col gap-0.5">
      <FieldError>{problem.message}</FieldError>
      {problem.detail && (
        <FieldDescription className="font-mono break-all">{problem.detail}</FieldDescription>
      )}
    </div>
  )
}
