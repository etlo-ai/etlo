import type { Role } from './principal.ts'
import { openTestAccounts, openTestEngine, serveTestWorkspaces } from '../testing/harness.ts'
import type { Accounts } from './accounts.ts'
import { parseTrustedProxy } from './proxy.ts'

export const OWNER = { name: 'Ada', email: 'ada@example.com', password: 'correct horse battery' }
export const PASSWORD = 'long enough pw'
const JSON_HEADERS = { 'content-type': 'application/json' }
export const bearer = (token: string) => ({ authorization: `Bearer ${token}` })
export const LAUNCH = bearer('t')

interface ServedEngineOptions {
  trustedProxies?: string[]
  pingEveryMs?: number
}

export async function servedEngine(
  accounts?: Accounts,
  { trustedProxies = [], pingEveryMs }: ServedEngineOptions = {},
) {
  const engine = await openTestEngine()
  const opened = accounts ?? (await openTestAccounts())
  const server = serveTestWorkspaces(
    { engines: new Map([['sales', engine]]), defaultId: 'sales' },
    {
      accounts: opened,
      trustedProxies: trustedProxies.map((value) => parseTrustedProxy(value)),
      pingEveryMs,
    },
  )
  const base = `http://127.0.0.1:${server.port}`
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) })
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    send('POST', path, body, headers)
  const put = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    send('PUT', path, body, headers)
  const del = (path: string, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: 'DELETE', headers })
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers })
  return { engine, accounts: opened, server, base, post, put, del, get }
}

export type Served = Awaited<ReturnType<typeof servedEngine>>

export async function setUp(served: Served) {
  const response = await served.post('/api/setup', OWNER, LAUNCH)
  const token = response.headers.get('set-auth-token')
  if (response.status !== 200 || !token) {
    throw new Error(`Setup answered ${response.status} without a session token: ${await response.text()}`)
  }
  return token
}

export async function invite(served: Served, headers: Record<string, string>, email: string, role: Role) {
  const response = await served.post('/api/invitations', { email, role }, headers)
  const text = await response.text()
  const body =
    response.status === 201 ? (JSON.parse(text) as { id: string; email: string; role: string }) : null
  if (!body || body.email !== email.toLowerCase() || body.role !== role) {
    throw new Error(`Inviting ${email} as ${role} answered ${response.status}: ${text}`)
  }
  return body.id
}

export function signUp(served: Served, email: string, invitationId?: string) {
  const headers: Record<string, string> = invitationId === undefined ? {} : { 'x-invitation': invitationId }
  return served.post('/auth/sign-up/email', { name: email.split('@')[0], email, password: PASSWORD }, headers)
}

export async function invitedUser(served: Served, ownerToken: string, email: string, role: Role) {
  const id = await invite(served, bearer(ownerToken), email, role)
  const signedUp = await signUp(served, email, id)
  const token = signedUp.headers.get('set-auth-token')
  if (signedUp.status !== 200 || !token) {
    throw new Error(
      `Signing ${email} up answered ${signedUp.status} without a token: ${await signedUp.text()}`,
    )
  }
  const cookie = signedUp.headers
    .getSetCookie()
    .map((line) => line.split(';')[0]!)
    .join('; ')
  if (!cookie.includes('session_token=')) throw new Error(`Signing ${email} up set no session cookie`)
  return { token, cookie }
}

interface MemberList {
  members: { id: string; userId: string; name: string; email: string; role: Role; createdAt: string }[]
  invitations: { id: string; email: string; role: Role; expiresAt: string; createdAt: string }[]
}

export async function members(served: Served, headers: Record<string, string> = LAUNCH) {
  const response = await served.get('/api/members', headers)
  if (response.status !== 200) {
    throw new Error(`Reading the member list answered ${response.status}: ${await response.text()}`)
  }
  const list = (await response.json()) as MemberList
  const idOf = (email: string) => {
    const member = list.members.find((candidate) => candidate.email === email)
    if (!member) throw new Error(`${email} is not in the member list`)
    return member.id
  }
  return { ...list, idOf }
}

export async function errorOf(response: Response) {
  const body = (await response.json()) as { error?: string; message?: string }
  return body.error ?? body.message ?? ''
}
