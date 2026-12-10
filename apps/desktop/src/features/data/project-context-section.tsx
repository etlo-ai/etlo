import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDownIcon, ChevronUpIcon } from 'lucide-react'
import { DocumentIcon, WarningIcon } from '~/components/icons'
import { Markdown } from '~/components/markdown'
import { Section } from '~/components/section'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { InputGroup, InputGroupTextarea } from '~/components/ui/input-group'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Progress, ProgressIndicator, ProgressTrack } from '~/components/ui/progress'
import { Skeleton } from '~/components/ui/skeleton'
import { toast } from '~/components/ui/toast'
import { undoToast } from '~/features/dashboard/saved-dashboard'
import {
  canSaveProjectContext,
  createContextPreviewStore,
  createProjectContextEditor,
  formatContextBytes,
  isLongProjectContext,
  isOverProjectContextLimit,
  MAX_PROJECT_CONTEXT_BYTES,
  savedProjectContextToastTitle,
  utf8ByteLength,
  type ProjectContextEditorState,
} from '~/features/data/project-context-store'
import { canEdit, useMe } from '~/lib/auth'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, type ProjectContext } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function ContextEditorCard({
  state,
  isPending,
  onChange,
  onCancel,
  onSave,
}: {
  state: Extract<ProjectContextEditorState, { mode: 'editing' }>
  isPending: boolean
  onChange: (markdown: string) => void
  onCancel: () => void
  onSave: () => void
}) {
  const bytes = utf8ByteLength(state.markdown)
  const overLimit = isOverProjectContextLimit(state.markdown)
  const saveable = canSaveProjectContext(state, isPending)
  const fillRatio = Math.min(1, bytes / MAX_PROJECT_CONTEXT_BYTES)
  return (
    <Panel>
      <PanelHeader className="justify-between">
        <span className="flex items-center gap-2 text-xs">
          <DocumentIcon className="text-muted-foreground size-3.5 shrink-0" />
          <code className="text-foreground font-mono font-medium">context.md</code>
          <span className="text-muted-foreground">Editing</span>
        </span>
        <span
          className={cn(
            'text-2xs tabular-nums',
            overLimit ? 'text-destructive-foreground font-medium' : 'text-muted-foreground',
          )}
        >
          {formatContextBytes(bytes)}
        </span>
      </PanelHeader>
      <Progress value={fillRatio * 100} aria-label="Share of the 8 KB limit used">
        <ProgressTrack className="rounded-none">
          <ProgressIndicator className={cn(overLimit && 'bg-destructive')} />
        </ProgressTrack>
      </Progress>
      <InputGroup variant="flush" className="-mb-px">
        <InputGroupTextarea
          aria-label="Project context"
          className="min-h-52 px-4 py-3 font-mono text-xs leading-relaxed"
          placeholder="Document durable business rules: fiscal calendar, excluded test accounts, acronyms, caveats…"
          value={state.markdown}
          aria-invalid={overLimit}
          disabled={isPending}
          onChange={(event) => onChange(event.target.value)}
        />
      </InputGroup>
      <PanelFooter className="justify-between">
        <span className={cn('text-xs', overLimit ? 'text-destructive-foreground' : 'text-muted-foreground')}>
          {overLimit ? 'Shorten to 8 KB or less to save.' : 'Read by the agent and MCP server on every turn.'}
        </span>
        <div className="flex items-center gap-1.5">
          <Button variant="ghost" size="sm" disabled={isPending} onClick={onCancel}>
            Cancel
          </Button>
          <Button size="sm" disabled={!saveable} pending={isPending} onClick={onSave}>
            Save
          </Button>
        </div>
      </PanelFooter>
    </Panel>
  )
}

function PresentContextPanel({
  context,
  editable,
  onBeginEdit,
}: {
  context: Extract<ProjectContext, { kind: 'present' }>
  editable: boolean
  onBeginEdit: (initial: string) => void
}) {
  const preview = useLocalStore(createContextPreviewStore)
  const expanded = useStore(preview)
  const collapsible = isLongProjectContext(context.markdown)
  const collapsed = collapsible && !expanded

  return (
    <Panel>
      <PanelHeader className="justify-between">
        <span className="flex min-w-0 items-center gap-2 text-xs">
          <DocumentIcon className="text-muted-foreground size-3.5 shrink-0" />
          <code className="text-foreground font-mono font-medium">context.md</code>
          <span className="text-muted-foreground text-2xs tabular-nums">
            {formatContextBytes(context.bytes)}
          </span>
        </span>
        <div className="flex items-center gap-1.5">
          {collapsible && expanded && (
            <Button variant="plain" size="sm" onClick={preview.toggle}>
              <ChevronUpIcon data-icon="inline-start" />
              Collapse
            </Button>
          )}
          {editable && (
            <Button variant="outline" size="sm" onClick={() => onBeginEdit(context.markdown)}>
              Edit
            </Button>
          )}
        </div>
      </PanelHeader>
      <div className="relative">
        <div
          data-data-reveal={expanded ? '' : undefined}
          className={cn('px-4 py-3 text-ui', collapsed && 'max-h-32 overflow-hidden')}
        >
          <Markdown>{context.markdown}</Markdown>
        </div>
        {collapsed && (
          <div className="from-background pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t to-transparent" />
        )}
      </div>
      {collapsed && (
        <PanelFooter className="justify-center">
          <Button variant="plain" size="xs" onClick={preview.expand}>
            Show full context
            <ChevronDownIcon data-icon="inline-end" />
          </Button>
        </PanelFooter>
      )}
    </Panel>
  )
}

function ContextBody({
  context,
  editable,
  onBeginEdit,
}: {
  context: ProjectContext
  editable: boolean
  onBeginEdit: (initial: string) => void
}) {
  if (context.kind === 'problem') {
    return (
      <Alert variant="destructive">
        <AlertTitle>Could not read context.md</AlertTitle>
        <AlertDescription>{context.problem}</AlertDescription>
        {editable && (
          <AlertAction>
            <Button variant="outline" size="sm" onClick={() => onBeginEdit('')}>
              Replace
            </Button>
          </AlertAction>
        )}
      </Alert>
    )
  }
  if (context.kind === 'missing') {
    return (
      <Empty variant="bordered">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <DocumentIcon />
          </EmptyMedia>
          <EmptyTitle>No project context yet</EmptyTitle>
          <EmptyDescription>
            Record durable business rules—fiscal calendar, test-account exclusions, acronyms, and caveats—so
            every agent turn and MCP client follows them.
          </EmptyDescription>
        </EmptyHeader>
        {editable && (
          <EmptyContent>
            <Button variant="outline" onClick={() => onBeginEdit('')}>
              Add project context
            </Button>
          </EmptyContent>
        )}
      </Empty>
    )
  }
  return <PresentContextPanel context={context} editable={editable} onBeginEdit={onBeginEdit} />
}

export function ProjectContextSection() {
  const queryClient = useQueryClient()
  const me = useMe()
  const contextQuery = useQuery({
    queryKey: queryKeys.projectContext,
    queryFn: client.projectContext.get,
  })
  const editor = useLocalStore(createProjectContextEditor)
  const state = useStore(editor)
  const save = useMutation({
    mutationFn: (markdown: string) => client.projectContext.save(markdown),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.projectContext, saved.context)
      undoToast(
        savedProjectContextToastTitle(saved.context.kind),
        saved.commit,
        'Put the project context back',
      )
    },
    onError: (error) => toast.error(error.message),
  })
  const editable = me.data ? canEdit(me.data.role) : false
  return (
    <Section
      title="Project context"
      description={
        <>
          Business rules in <code className="font-mono">context.md</code>, read by the agent and MCP server
        </>
      }
    >
      {contextQuery.isPending ? (
        <Skeleton className="h-28 w-full" />
      ) : contextQuery.isError ? (
        <Alert variant="destructive">
          <WarningIcon />
          <AlertTitle>Couldn't load project context</AlertTitle>
          <AlertDescription>{contextQuery.error.message}</AlertDescription>
        </Alert>
      ) : state.mode === 'editing' ? (
        <ContextEditorCard
          state={state}
          isPending={save.isPending}
          onChange={editor.change}
          onCancel={editor.cancel}
          onSave={() =>
            save.mutate(state.markdown, {
              onSuccess: () => editor.finishSave(),
            })
          }
        />
      ) : (
        <ContextBody context={contextQuery.data} editable={editable} onBeginEdit={editor.beginEdit} />
      )}
    </Section>
  )
}
