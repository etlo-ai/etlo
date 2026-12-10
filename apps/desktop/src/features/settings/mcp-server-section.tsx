import type { FormEvent } from 'react'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { XIcon } from 'lucide-react'
import { WarningIcon } from '~/components/icons'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { PanelNotice } from '~/components/panel-notice'
import { ProviderLogo } from '~/components/provider-logo'
import { TrustScreen } from '~/components/trust-screen'
import { Button } from '~/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import { Input } from '~/components/ui/input'
import { Skeleton } from '~/components/ui/skeleton'
import { Switch } from '~/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import {
  canCreateAccessToken,
  createAccessTokenForm,
  createAccessTokenRevocation,
  setupToken,
  type AccessTokenFormState,
} from '~/features/settings/access-token-store'
import {
  clientSetups,
  localMcpEndpoint,
  servedMcpEndpoint,
  type ClientSetup,
  type McpEndpoint,
  type StdioProxy,
} from '~/features/settings/mcp-client-setup'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowActions,
  SettingsRowsSkeleton,
  SettingsValue,
} from '~/features/settings/settings-row'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { canManageMembers, served, useMe, useVersion } from '~/lib/auth'
import { desktop, type DesktopBridge, type LocalMcpServerState } from '~/lib/desktop'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client, getEngine, type AccessTokenSummary, type CreatedAccessToken } from '~/lib/engine'
import { reportError } from '~/lib/errors'
import { formatDate, timeAgo } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

type AccessTokenForm = ReturnType<typeof createAccessTokenForm>

async function copy(text: string, title: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast({ title, type: 'success' })
  } catch (error) {
    toast({ title: "Couldn't copy", description: (error as Error).message, type: 'error' })
  }
}

function useLocalMcpServer(bridge: DesktopBridge | undefined) {
  return useQuery({
    queryKey: queryKeys.localMcpServer,
    queryFn: bridge ? () => bridge.localMcpServer.get() : skipToken,
  })
}

function useServedEndpoint(): McpEndpoint | undefined {
  const engine = useQuery({ queryKey: queryKeys.engine, queryFn: getEngine, staleTime: Infinity })
  const version = useVersion()
  if (!served || !engine.data || !version.data) return undefined
  return servedMcpEndpoint(engine.data.url, version.data.secureCookies)
}

function useAccessTokens() {
  return useQuery({ queryKey: queryKeys.accessTokens, queryFn: client.accessTokens.list, staleTime: 0 })
}

export function McpServerSection() {
  const formStore = useLocalStore(createAccessTokenForm)
  const form = useStore(formStore)
  const local = useLocalMcpServer(desktop)
  const servedEndpoint = useServedEndpoint()
  const endpoint = local.data ? localMcpEndpoint(local.data) : servedEndpoint
  return (
    <>
      <TrustScreen kind="mcp-server" />
      {desktop && <LocalServerGroup bridge={desktop} state={local.data} />}
      <AccessTokensGroup formStore={formStore} form={form} />
      <ClientSetupGroup
        endpoint={endpoint}
        form={form}
        stdioProxy={local.data?.stdioProxy}
        waitsForLocalServer={local.data !== undefined && local.data.listener.kind !== 'listening'}
      />
    </>
  )
}

function listenerDescription(state: LocalMcpServerState, pending: boolean) {
  if (pending) return 'Restarting the engine…'
  switch (state.listener.kind) {
    case 'off':
      return `Off. Uses 127.0.0.1:${state.port}, this computer only.`
    case 'listening':
      return 'Listening on this computer only.'
    case 'not-listening':
      return state.listener.error
  }
}

function localServerNote(shared: boolean) {
  return shared
    ? 'While sharing is on, colleagues also reach MCP at the sharing address.'
    : 'Read-only access for Claude Code, Cursor, Claude Desktop, Codex and Antigravity.'
}

interface LocalServerProps {
  bridge: DesktopBridge
  state: LocalMcpServerState | undefined
}

function LocalServerGroup({ bridge, state }: LocalServerProps) {
  const sharing = useQuery({ queryKey: queryKeys.sharing, queryFn: () => bridge.sharing.get() })
  return (
    <SettingsGroup title="MCP server" note={localServerNote(sharing.data?.enabled === true)}>
      {state ? (
        <LocalServerRows bridge={bridge} state={state} />
      ) : (
        <SettingsRowsSkeleton rows={1} control="switch" />
      )}
    </SettingsGroup>
  )
}

function LocalServerRows({ bridge, state }: { bridge: DesktopBridge; state: LocalMcpServerState }) {
  const queryClient = useQueryClient()
  const tokens = useAccessTokens()
  const change = useMutation({
    mutationFn: (enabled: boolean) => bridge.localMcpServer.set(enabled),
    onSuccess: (next) => queryClient.setQueryData(queryKeys.localMcpServer, next),
    onError: (error) =>
      toast({ title: "Couldn't change the MCP server", description: error.message, type: 'error' }),
  })
  const { listener } = state
  const failed = listener.kind === 'not-listening'
  return (
    <>
      <SettingsRow
        title={failed ? 'On, but not listening' : 'Local MCP server'}
        description={
          <span className={failed ? 'text-destructive-foreground' : undefined}>
            {listenerDescription(state, change.isPending)}
          </span>
        }
      >
        <Switch
          aria-label="Local MCP server"
          checked={listener.kind !== 'off'}
          disabled={change.isPending}
          onCheckedChange={(enabled) => change.mutate(enabled)}
        />
      </SettingsRow>
      {listener.kind === 'listening' && (
        <SettingsRow title={<span className="font-mono text-xs">{listener.url}</span>}>
          <Button variant="ghost" onClick={() => void copy(listener.url, 'Address copied')}>
            Copy
          </Button>
        </SettingsRow>
      )}
      {listener.kind === 'listening' && tokens.data?.accessTokens.length === 0 && (
        <SettingsRow title="No access token yet" description="Create one below to connect a client." />
      )}
    </>
  )
}

function accessTokensNote(seesEveryone: boolean) {
  return seesEveryone
    ? 'Read-only, MCP only. Admins and owners can revoke anyone’s.'
    : 'Read-only, MCP only. Revoked tokens stop working immediately.'
}

interface AccessTokensGroupProps {
  formStore: AccessTokenForm
  form: AccessTokenFormState
}

function AccessTokensGroup({ formStore, form }: AccessTokensGroupProps) {
  const queryClient = useQueryClient()
  const me = useMe()
  const tokens = useAccessTokens()
  const create = useMutation({
    mutationFn: () => formStore.submit(client.accessTokens.create),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.accessTokens }),
    onError: (error) => reportError(error, 'create the access token'),
  })
  const withAccounts = useVersion().data?.auth === 'session'
  const seesEveryone = withAccounts && me.data !== undefined && canManageMembers(me.data.role)

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    create.mutate()
  }

  return (
    <SettingsGroup title="Access tokens" note={accessTokensNote(seesEveryone)}>
      {form.reveal.kind === 'revealed' && (
        <RevealedTokenRow accessToken={form.reveal.accessToken} onDismiss={formStore.dismiss} />
      )}
      <SettingsRow title="New token" description="Name it for its client.">
        <form className="flex items-center gap-2" onSubmit={onSubmit}>
          <Input
            aria-label="Access token name"
            placeholder="Cursor"
            className="w-48"
            maxLength={100}
            value={form.name}
            onChange={(event) => formStore.editName(event.target.value)}
          />
          <Button type="submit" pending={create.isPending} disabled={!canCreateAccessToken(form)}>
            Create
          </Button>
        </form>
      </SettingsRow>
      {tokens.isPending && <SettingsRowsSkeleton rows={1} control="value" />}
      {tokens.error && (
        <PanelNotice
          tone="error"
          action={
            <Button
              variant="outline"
              size="sm"
              pending={tokens.isFetching}
              onClick={() => void tokens.refetch()}
            >
              Retry
            </Button>
          }
        >
          Couldn't load the access tokens. {tokens.error.message}
        </PanelNotice>
      )}
      {tokens.data?.accessTokens.map((token) => (
        <AccessTokenRow
          key={token.id}
          accessToken={token}
          showCreator={withAccounts}
          onRevoked={formStore.revoked}
        />
      ))}
    </SettingsGroup>
  )
}

function RevealedTokenRow({
  accessToken,
  onDismiss,
}: {
  accessToken: CreatedAccessToken
  onDismiss: () => void
}) {
  return (
    <div className="bg-subtle flex flex-col gap-3 px-6 py-4">
      <div className="flex items-start gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <p className="text-ui font-medium">{accessToken.name}</p>
          <p className="text-muted-foreground text-xs/relaxed">
            Shown once. Filled into the setups below until you leave.
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Dismiss the new token"
          tooltip="Dismiss"
          onClick={onDismiss}
        >
          <XIcon />
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <Input
          readOnly
          aria-label="New access token"
          className="min-w-0 flex-1 font-mono select-all"
          value={accessToken.token}
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button onClick={() => void copy(accessToken.token, 'Access token copied')}>Copy token</Button>
      </div>
    </div>
  )
}

function tokenDescription(token: AccessTokenSummary, showCreator: boolean) {
  const parts = [token.hint]
  if (showCreator) parts.push(`created by ${token.creator.name}`)
  parts.push(`created ${formatDate(token.createdAt)}`)
  parts.push(token.lastUsedAt ? `last used ${timeAgo(token.lastUsedAt, undefined, 'narrow')}` : 'never used')
  return parts.join(' · ')
}

interface AccessTokenRowProps {
  accessToken: AccessTokenSummary
  showCreator: boolean
  onRevoked: (id: string) => void
}

function AccessTokenRow({ accessToken, showCreator, onRevoked }: AccessTokenRowProps) {
  const queryClient = useQueryClient()
  const revocation = useLocalStore(createAccessTokenRevocation)
  const confirming = useStore(revocation)
  const revoke = useMutation({
    mutationFn: () => client.accessTokens.revoke(accessToken.id),
    onSuccess: () => onRevoked(accessToken.id),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.accessTokens }),
    onError: (error) => reportError(error, `revoke ${accessToken.name}`),
  })
  return (
    <SettingsRow title={accessToken.name} description={tokenDescription(accessToken, showCreator)}>
      <SettingsRowActions>
        <SettingsValue>Viewer</SettingsValue>
        <Button
          variant="ghost"
          size="icon"
          aria-label={`Revoke ${accessToken.name}`}
          tooltip="Revoke token"
          disabled={revoke.isPending}
          onClick={revocation.open}
        >
          <XIcon />
        </Button>
      </SettingsRowActions>
      <ConfirmDeleteDialog
        open={confirming}
        onOpenChange={revocation.setOpen}
        title={`Revoke ${accessToken.name}?`}
        description="Clients using it will be refused immediately."
        action="Revoke access token"
        pending={revoke.isPending}
        onConfirm={() => revocation.confirm(() => revoke.mutateAsync())}
      />
    </SettingsRow>
  )
}

function reachNote(endpoint: McpEndpoint) {
  switch (endpoint.reach) {
    case 'this-computer':
      return 'This computer only'
    case 'tailnet':
      return 'Tailnet · encrypted'
    case 'https':
      return 'HTTPS · encrypted'
    case 'unencrypted-network':
      return 'Unencrypted, this network only'
    case 'refused-plain-http':
      return 'Refused over plain HTTP'
  }
}

function EndpointWarning({ endpoint }: { endpoint: McpEndpoint }) {
  if (endpoint.reach === 'unencrypted-network') {
    return (
      <PanelNotice tone="error" icon={<WarningIcon />}>
        Unencrypted, this network only: anyone on the network can read the token. Only on a network you trust.
      </PanelNotice>
    )
  }
  if (endpoint.reach === 'refused-plain-http') {
    return (
      <PanelNotice tone="error" icon={<WarningIcon />}>
        Refused over plain HTTP. Connect over HTTPS or Tailscale instead.
      </PanelNotice>
    )
  }
  return null
}

function ClientSetupCode({ setup }: { setup: ClientSetup }) {
  const lines = useHighlightedCode(setup.text, setup.language)
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{setup.language}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={setup.text} aria-label={`Copy the ${setup.label} setup`} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent wrap>
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

interface ClientSetupGroupProps {
  endpoint: McpEndpoint | undefined
  form: AccessTokenFormState
  stdioProxy: StdioProxy | undefined
  waitsForLocalServer: boolean
}

function ClientSetupGroup({ endpoint, form, stdioProxy, waitsForLocalServer }: ClientSetupGroupProps) {
  const token = setupToken(form)
  const setups = endpoint ? clientSetups(endpoint, token, stdioProxy) : []
  return (
    <SettingsGroup
      title="Connect a client"
      note={
        token.kind === 'revealed'
          ? 'Your new token is filled in below until you leave.'
          : 'Replace PASTE_YOUR_ACCESS_TOKEN, or create a token above.'
      }
    >
      {!endpoint && (
        <>
          <SettingsRowsSkeleton rows={1} control="value" />
          <div className="flex flex-col gap-2 px-6 py-4" aria-hidden>
            <Skeleton className="h-7.5 w-64 rounded-md" />
            <Skeleton className="h-32" />
          </div>
        </>
      )}
      {endpoint && (
        <>
          <SettingsRow
            title={<span className="font-mono text-xs">{endpoint.url}</span>}
            description={reachNote(endpoint)}
          >
            <Button variant="ghost" onClick={() => void copy(endpoint.url, 'Address copied')}>
              Copy
            </Button>
          </SettingsRow>
          <EndpointWarning endpoint={endpoint} />
          {waitsForLocalServer && (
            <PanelNotice tone="muted">Turn on the local MCP server above to connect.</PanelNotice>
          )}
          <Tabs defaultValue={setups[0]?.client} className="px-6 py-4">
            <TabsList variant="bar">
              {setups.map((setup) => (
                <TabsTrigger key={setup.client} value={setup.client}>
                  <ProviderLogo provider={setup.logo} className="size-3.5" />
                  {setup.label}
                </TabsTrigger>
              ))}
            </TabsList>
            {setups.map((setup) => (
              <TabsContent key={setup.client} value={setup.client} className="flex flex-col gap-2">
                <p className="text-muted-foreground text-xs/relaxed">{setup.where}</p>
                <ClientSetupCode setup={setup} />
              </TabsContent>
            ))}
          </Tabs>
        </>
      )}
    </SettingsGroup>
  )
}
