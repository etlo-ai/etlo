import { CheckIcon, XIcon } from 'lucide-react'
import { InfoIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import type { ConnectionTest } from '~/lib/engine'
import { HostKeyTrust, type HostKeySeen } from './host-key-trust'
import type { ConnectionTestShown } from '../sources/source-form-reducer'

type TestNote = ConnectionTest['notes'][number]

function StageLine({ outcome, message }: { outcome: 'passed' | 'failed'; message: string }) {
  return (
    <li className="flex items-start gap-2">
      {outcome === 'passed' ? (
        <CheckIcon className="text-success-foreground mt-px size-3.5 shrink-0" aria-label="Passed" />
      ) : (
        <XIcon className="text-destructive-foreground mt-px size-3.5 shrink-0" aria-label="Failed" />
      )}
      <span className={outcome === 'failed' ? 'text-destructive-foreground' : undefined}>{message}</span>
    </li>
  )
}

function Note({ note }: { note: TestNote }) {
  return (
    <div className="flex flex-col gap-2 rounded-md border px-3 py-2">
      <p className="flex items-start gap-2">
        <InfoIcon className="text-muted-foreground mt-px size-3.5 shrink-0" />
        <span>{note.message}</span>
      </p>
      {note.kind === 'script' && (
        <CodeBlock size="sm">
          <CodeBlockHeader>
            <CodeBlockTitle>To run in the database</CodeBlockTitle>
            <CodeBlockActions>
              <CodeBlockCopyButton value={note.script} />
            </CodeBlockActions>
          </CodeBlockHeader>
          <CodeBlockContent wrap>{note.script}</CodeBlockContent>
        </CodeBlock>
      )}
    </div>
  )
}

function Outcome({
  shown,
  onAccept,
}: {
  shown: ConnectionTestShown
  onAccept: (hostKey: HostKeySeen) => void
}) {
  if (shown.status === 'failed') return <p className="text-destructive-foreground">{shown.message}</p>
  if (shown.status !== 'tested') return null
  const { test } = shown
  return (
    <>
      <ul className="flex flex-col gap-1">
        {test.passed.map(({ stage, message }) => (
          <StageLine key={stage} outcome="passed" message={message} />
        ))}
        {test.status !== 'passed' && <StageLine outcome="failed" message={test.failed.message} />}
      </ul>
      {test.status === 'key-to-accept' && (
        <HostKeyTrust hostKey={test.hostKey} pending={false} onAccept={onAccept} />
      )}
      {test.notes.map((note) => (
        <Note key={note.message} note={note} />
      ))}
    </>
  )
}

export function ConnectionTestPanel({
  shown,
  ready,
  hosts,
  onTest,
  onAccept,
}: {
  shown: ConnectionTestShown
  ready: boolean
  hosts: string[]
  onTest: () => void
  onAccept: (hostKey: HostKeySeen) => void
}) {
  const testing = shown.status === 'testing'
  return (
    <div className="flex flex-col gap-2 text-xs">
      <div className="flex items-center gap-3">
        <Button type="button" variant="outline" disabled={!ready} pending={testing} onClick={onTest}>
          Test connection
        </Button>
        {shown.status === 'untested' && hosts.length > 0 && (
          <span className="text-muted-foreground">
            Sends credentials to <span className="text-foreground font-mono">{hosts.join(', ')}</span>. Saves
            nothing.
          </span>
        )}
        {shown.status === 'untested' && hosts.length === 0 && (
          <span className="text-muted-foreground">Saves nothing.</span>
        )}
      </div>
      <Outcome shown={shown} onAccept={onAccept} />
    </div>
  )
}
