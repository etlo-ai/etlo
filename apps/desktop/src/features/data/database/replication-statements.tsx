import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { XIcon } from 'lucide-react'
import { InfoIcon } from '~/components/icons'
import { cn } from '~/lib/cn'
import { Checkbox } from '~/components/ui/checkbox'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from '~/components/ui/field'
import { Spinner } from '~/components/ui/spinner'
import { useDebouncedValue } from '~/hooks/use-debounced-value'
import { client, type DraftInput } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { HostKeyTrust, type HostKeySeen } from './host-key-trust'
import { keyOffered, keyTestOf } from './readiness-key'
import type { ReplicationNames, StatementsApproval, StatementsShown } from '../sources/source-form-reducer'

const SETTLE_MS = 400

type Readiness = Extract<Awaited<ReturnType<typeof client.sources.readiness>>, { status: 'loaded' }>

function Statement({ title, statement }: { title: string; statement: string }) {
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={statement} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap>{statement}</CodeBlockContent>
    </CodeBlock>
  )
}

function Lacks({ readiness }: { readiness: Readiness }) {
  if (readiness.lacks.length === 0) return null
  return (
    <ul className="flex flex-col gap-2">
      {readiness.lacks.map((lack) => (
        <li key={lack.message} className="flex flex-col gap-2">
          <p className="flex items-start gap-2">
            <XIcon className="text-destructive-foreground mt-px size-3.5 shrink-0" aria-label="Lacks" />
            <span className="text-destructive-foreground">{lack.message}</span>
          </p>
          {lack.kind === 'owner-runs' && <Statement title="For an owner to run" statement={lack.statement} />}
        </li>
      ))}
    </ul>
  )
}

function Approval({
  readiness,
  shown,
  checking,
  statements,
  onApprove,
  onWithdraw,
}: {
  readiness: Readiness
  shown: StatementsShown
  checking: boolean
  statements: StatementsApproval
  onApprove: (names: ReplicationNames, shown: StatementsShown) => void
  onWithdraw: () => void
}) {
  return (
    <>
      <ul className="flex flex-col gap-2">
        {readiness.statements.map(({ does, statement, runBy }) => (
          <li key={statement} className="flex flex-col gap-1">
            <span>
              {does}
              <span className="text-muted-foreground">
                {runBy === 'etlo' ? ' · Etlo runs it' : ' · a table owner runs it'}
              </span>
            </span>
            <Statement title="Statement" statement={statement} />
          </li>
        ))}
      </ul>
      <Field orientation="horizontal">
        <Checkbox
          id="approve-statements"
          disabled={checking}
          checked={statements.status === 'approved'}
          onCheckedChange={(checked) => (checked ? onApprove(readiness.names, shown) : onWithdraw())}
        />
        <FieldContent>
          <FieldLabel htmlFor="approve-statements">I approve these statements</FieldLabel>
          <FieldDescription>
            Etlo runs only these, on its own publication and slot. It never writes rows.
          </FieldDescription>
        </FieldContent>
      </Field>
    </>
  )
}

export function ReplicationStatements({
  draft,
  ready,
  tunnelled,
  statements,
  onApprove,
  onWithdraw,
  onAcceptKey,
}: {
  draft: DraftInput
  ready: boolean
  tunnelled: boolean
  statements: StatementsApproval
  onApprove: (names: ReplicationNames, shown: StatementsShown) => void
  onWithdraw: () => void
  onAcceptKey: (hostKey: HostKeySeen) => void
}) {
  const { settled, settling } = useDebouncedValue(draft, SETTLE_MS)
  const checked = useQuery({
    queryKey: queryKeys.sourceReadiness.of(settled),
    queryFn: () => client.sources.readiness(settled),
    enabled: ready && !settling,
    placeholderData: keepPreviousData,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const loaded = checked.data?.status === 'loaded' ? checked.data : null
  const failed = checked.error?.message ?? (checked.data?.status === 'loaded' ? null : checked.data?.message)
  const keyTest = keyTestOf(settled, { tunnelled, failed: failed !== undefined && failed !== null })
  const keyChecked = useQuery({
    queryKey: queryKeys.sourceReadiness.keyTest(keyTest ?? settled),
    queryFn: () => client.sources.test(keyTest ?? settled),
    enabled: keyTest !== null,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
  })
  const hostKey = keyTest === null ? null : keyOffered(keyChecked.data)
  const checkingKey = keyTest !== null && keyChecked.isPending
  const checking = ready && (settling || checked.isFetching || checked.isPlaceholderData || checkingKey)
  return (
    <Field>
      <div className="flex items-center justify-between gap-3">
        <FieldLabel>Logical replication</FieldLabel>
        {checking && (
          <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
            <Spinner className="size-3" /> Checking the server…
          </span>
        )}
      </div>
      <div
        className={cn('flex flex-col gap-3 text-xs transition-opacity', checking && loaded && 'opacity-50')}
      >
        {!ready && (
          <p className="text-muted-foreground flex items-start gap-2">
            <InfoIcon className="mt-px size-3.5 shrink-0" />
            Pick tables to see the statements Etlo runs.
          </p>
        )}
        {failed && !checkingKey && !hostKey && <FieldError>{failed}</FieldError>}
        {hostKey && <HostKeyTrust hostKey={hostKey} pending={false} onAccept={onAcceptKey} />}
        {loaded && <Lacks readiness={loaded} />}
        {loaded && (
          <Approval
            readiness={loaded}
            shown={checking ? 'for settings since edited' : 'for these settings'}
            checking={checking}
            statements={statements}
            onApprove={onApprove}
            onWithdraw={onWithdraw}
          />
        )}
      </div>
    </Field>
  )
}
