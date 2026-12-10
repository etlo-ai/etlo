import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from '~/components/ui/toast'
import { desktop } from '~/lib/desktop'
import { client, getEngine, workspacePrefix, type Role } from '~/lib/engine'
import { workspaceLabel } from '~/lib/format'
import { useProjectSettings } from '~/lib/project'
import { queryKeys } from '~/lib/query-keys'
import { markUnauthorized } from '~/lib/session'

export type { Invitation, Me, Member, Role } from '~/lib/engine'

export const ROLES: Role[] = ['viewer', 'member', 'admin', 'owner']

export const ROLE_LABELS: Record<Role, string> = {
  viewer: 'Viewer',
  member: 'Member',
  admin: 'Admin',
  owner: 'Owner',
}

export const canManageMembers = (role: Role) => role === 'admin' || role === 'owner'

export const canEdit = (role: Role) => role !== 'viewer'

const canAskAgent = (role: Role) => canEdit(role)

export const served = !desktop

interface AuthResult<T> {
  data: T | null
  error: { message?: string | undefined; statusText: string } | null
}

let authClient: OriginClient | undefined

interface OriginClient {
  origin: string
  client: Awaited<ReturnType<typeof buildAuthClient>>
}

async function buildAuthClient(origin: string) {
  const { createAuthClient } = await import('better-auth/react')
  return createAuthClient({
    baseURL: origin,
    basePath: '/auth',
  })
}

async function auth() {
  const { url } = await getEngine()
  const { origin } = new URL(url)
  if (authClient?.origin !== origin) authClient = { origin, client: await buildAuthClient(origin) }
  return authClient.client
}

function unwrap<T>(result: AuthResult<T>) {
  if (result.error) throw new Error(result.error.message ?? result.error.statusText)
  // better-auth: answers data or error, never neither.
  if (result.data === undefined || result.data === null) {
    throw new Error('The server returned an empty authentication response. Try signing in again.')
  }
  return result.data
}

export const version = () => client.version()

const me = () => client.me()

export async function signIn(email: string, password: string) {
  const client = await auth()
  unwrap(await client.signIn.email({ email, password }))
}

export async function signUp(invitationId: string, name: string, email: string, password: string) {
  const client = await auth()
  const fetchOptions = { headers: { 'x-invitation': invitationId } }
  unwrap(await client.signUp.email({ name, email, password, fetchOptions }))
}

async function signOut() {
  const client = await auth()
  unwrap(await client.signOut())
}

export function useAccount() {
  return useQuery({ queryKey: queryKeys.account, queryFn: () => client.account.get(), retry: false })
}

export function useVersion() {
  return useQuery({ queryKey: queryKeys.version, queryFn: version, retry: false })
}

export function useMe() {
  return useQuery({ queryKey: queryKeys.me, queryFn: me, retry: false })
}

export function useMayAskAgent() {
  const { data } = useMe()
  return data !== undefined && canAskAgent(data.role)
}

export function useSignOut() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: signOut,
    onSuccess: () => {
      queryClient.removeQueries()
      markUnauthorized()
    },
    onError: (error) => toast({ title: `Couldn't sign out: ${error.message}`, type: 'error' }),
  })
}

export function useWorkspaceName(path: string | undefined) {
  const current = useMe()
  const project = useProjectSettings()
  if (project.data?.name) return project.data.name
  if (served && current.data) return current.data.workspace.name
  return workspaceLabel(path)
}

export function servedUiUrl() {
  if (!served) return undefined
  return `${location.origin}${workspacePrefix()}/`
}

export function invitationLink(uiUrl: string, invitationId: string) {
  return `${uiUrl}?invitation=${encodeURIComponent(invitationId)}`
}
