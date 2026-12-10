import {
  communityAuthorOf,
  communitySlugOf,
  formatCommunityId,
  nextPatch,
} from '@etlo/connector-sdk/community-id'
import type { FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '~/components/ui/dialog'
import { Field, FieldDescription, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { toast } from '~/components/ui/toast'
import { publishAnswerToasts } from '~/features/connectors/connector-call-answers'
import {
  authorToPublish,
  authorTyped,
  closedPublishDialog,
  problemsShown,
  publishDialogOpen,
  publishDialogReducer,
  slugToPublish,
  slugTyped,
  slugWasEdited,
  versionToPublish,
  versionTyped,
} from '~/features/connectors/publish-dialog-reducer'
import { useEffectStore, useSelector } from '~/lib/effect-store'
import { client, type ConnectorSummary } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { queryKeys } from '~/lib/query-keys'

function targetSlugOf(connector: ConnectorSummary, author: string) {
  const fromAuthor = connector.addedFrom ? communityAuthorOf(connector.addedFrom.connector) : null
  return connector.addedFrom && fromAuthor === author
    ? communitySlugOf(connector.addedFrom.connector)
    : connector.id
}

function PublishFields({
  savedHandle,
  author,
  slug,
  version,
  onAuthorChange,
  onSlugChange,
  onVersionChange,
}: {
  savedHandle: string | null
  author: string
  slug: string
  version: string
  onAuthorChange: (author: string) => void
  onSlugChange: (slug: string) => void
  onVersionChange: (version: string) => void
}) {
  if (savedHandle) {
    return (
      <div className="grid grid-cols-2 gap-4">
        <Field>
          <FieldLabel htmlFor="publish-slug">Slug</FieldLabel>
          <Input
            id="publish-slug"
            className="font-mono"
            value={slug}
            onChange={(event) => onSlugChange(event.target.value)}
            placeholder="my_connector"
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="publish-version">Version</FieldLabel>
          <Input
            id="publish-version"
            className="font-mono"
            value={version}
            onChange={(event) => onVersionChange(event.target.value)}
            placeholder="1.0.1"
          />
        </Field>
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-4">
        <Field>
          <FieldLabel htmlFor="publish-author">Handle</FieldLabel>
          <InputGroup>
            <InputGroupAddon>@</InputGroupAddon>
            <InputGroupInput
              id="publish-author"
              className="font-mono"
              value={author}
              onChange={(event) => onAuthorChange(event.target.value)}
              placeholder="your-handle"
            />
          </InputGroup>
        </Field>
        <Field>
          <FieldLabel htmlFor="publish-slug">Slug</FieldLabel>
          <Input
            id="publish-slug"
            className="font-mono"
            value={slug}
            onChange={(event) => onSlugChange(event.target.value)}
            placeholder="my_connector"
          />
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor="publish-version">Version</FieldLabel>
        <Input
          id="publish-version"
          className="font-mono"
          value={version}
          onChange={(event) => onVersionChange(event.target.value)}
          placeholder="1.0.1"
        />
      </Field>
    </div>
  )
}

function PublishHelp({ author, targetSlug }: { author: string; targetSlug: string }) {
  return (
    <FieldDescription>
      {author && targetSlug ? (
        <>
          Publishes as <span className="font-mono">{formatCommunityId(author, targetSlug)}</span>
        </>
      ) : (
        'Saved on this computer for future publishes.'
      )}
    </FieldDescription>
  )
}

function PublishProblems({ problems }: { problems: ReturnType<typeof problemsShown> }) {
  if (problems.length === 0) return null
  return (
    <Alert variant="destructive">
      <AlertDescription>
        <ul className="flex flex-col gap-1.5">
          {problems.map((problem) => (
            <li key={`${problem.path.join('.')}:${problem.message}`}>
              <span className="font-mono">{problem.path.join('.') || 'publication'}</span>: {problem.message}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}

function publishInputOf(savedHandle: string | null, author: string, slug: string, version: string) {
  if (!version || !author || !slug) return null
  return savedHandle ? { version, slug } : { version, slug, author }
}

export function usePublishConnectorDialog(connector: ConnectorSummary) {
  const settings = useQuery({ queryKey: queryKeys.settings, queryFn: client.settings.get })
  const savedHandle = settings.data?.communityHandle ?? null
  const canPublish = Boolean(settings.data?.canPublishToCommunity) && connector.errors.length === 0
  const queryClient = useQueryClient()
  const store = useEffectStore(
    publishDialogReducer,
    () =>
      closedPublishDialog(
        nextPatch(connector.version) ?? '',
        savedHandle ?? '',
        targetSlugOf(connector, savedHandle ?? ''),
      ),
    {},
  )
  const { dispatch } = store
  const open = useSelector(store, publishDialogOpen)
  const author = useSelector(store, authorTyped)
  const slug = useSelector(store, slugTyped)
  const slugEdited = useSelector(store, slugWasEdited)
  const version = useSelector(store, versionTyped)
  const problems = useSelector(store, problemsShown)
  const typedAuthor = useSelector(store, authorToPublish)
  const typedSlug = useSelector(store, slugToPublish)
  const normalizedAuthor = savedHandle ?? typedAuthor
  const defaultSlug = targetSlugOf(connector, normalizedAuthor)
  const displayedSlug = slugEdited ? slug : defaultSlug
  const targetSlug = slugEdited ? typedSlug : defaultSlug
  const nextInput = publishInputOf(
    savedHandle,
    normalizedAuthor,
    targetSlug,
    useSelector(store, versionToPublish),
  )
  const publish = useMutation({
    mutationFn: (input: { version: string; slug: string; author?: string }) =>
      client.connectors.publish(connector.id, input),
    onSuccess: (outcome) => {
      for (const shown of publishAnswerToasts(connector.name, outcome)) toast(shown)
      void queryClient.invalidateQueries({ queryKey: queryKeys.community.all })
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings })
      void queryClient.invalidateQueries({ queryKey: queryKeys.connectors })
    },
    onError: (error) => reportError(error, 'publish the connector'),
  })

  function submit(event: FormEvent) {
    event.preventDefault()
    if (!nextInput) return
    dispatch({ type: 'publish-asked' })
    publish.mutate(nextInput, {
      onSuccess: (outcome) => dispatch({ type: 'publish-answered', outcome }),
      onError: () => dispatch({ type: 'publish-failed' }),
    })
  }

  function openDialog() {
    dispatch({
      type: 'opened',
      version: nextPatch(connector.version) ?? '',
      author: savedHandle ?? '',
      slug: targetSlugOf(connector, savedHandle ?? ''),
    })
  }

  const dialog = (
    <Dialog open={open} onOpenChange={(next) => (next ? openDialog() : dispatch({ type: 'closed' }))}>
      <DialogContent>
        <form onSubmit={submit} className="contents">
          <DialogHeader>
            <DialogTitle>Publish {connector.name}</DialogTitle>
            <DialogDescription>Share this connector with the community.</DialogDescription>
          </DialogHeader>
          <PublishFields
            savedHandle={savedHandle}
            author={author}
            slug={displayedSlug}
            version={version}
            onAuthorChange={(next) => dispatch({ type: 'author-typed', author: next })}
            onSlugChange={(next) => dispatch({ type: 'slug-typed', slug: next })}
            onVersionChange={(next) => dispatch({ type: 'version-typed', version: next })}
          />
          <PublishHelp author={normalizedAuthor} targetSlug={targetSlug} />
          <PublishProblems problems={problems} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => dispatch({ type: 'closed' })}>
              Cancel
            </Button>
            <Button type="submit" pending={publish.isPending} disabled={!nextInput}>
              Publish
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )

  return { canPublish, open: openDialog, dialog }
}
