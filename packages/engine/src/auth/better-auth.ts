import type { Database } from 'bun:sqlite'
import { betterAuth, type BetterAuthOptions, getCurrentAdapter } from 'better-auth'
import { APIError, createAuthMiddleware } from 'better-auth/api'
import { bearer, organization } from 'better-auth/plugins'
import { createAccessControl } from 'better-auth/plugins/access'
import { defaultStatements } from 'better-auth/plugins/organization/access'
import type { AccountsOptions } from './accounts.ts'
import { type Adapter, joinByInvitation, membershipOf, openInvitationFor } from './members.ts'
import { CLIENT_IP_HEADER, ownOrigins } from './request-origins.ts'

export { APIError }

const INVITATION_HEADER = 'x-invitation'

const access = createAccessControl(defaultStatements)
const ROLES = {
  owner: access.newRole({
    organization: ['update', 'delete'],
    member: ['create', 'update', 'delete'],
    invitation: ['create', 'cancel'],
  }),
  admin: access.newRole({ member: ['create', 'update', 'delete'], invitation: ['create', 'cancel'] }),
  member: access.newRole({}),
  viewer: access.newRole({}),
}

export type Auth = ReturnType<typeof buildAuth>

export function buildAuth(input: AuthOptionsInput) {
  return betterAuth(authOptions(input))
}

export async function adapterOf(auth: Auth) {
  const context = await auth.$context
  return getCurrentAdapter(context.adapter)
}

export interface AuthOptionsInput extends Omit<AccountsOptions, 'origins'> {
  database: Database
  origins: string[]
  adapter: () => Promise<Adapter>
  onJoin?: () => void
}

async function invitationOf(adapter: Adapter, request: Request, email: string) {
  const id = request.headers.get(INVITATION_HEADER)
  if (!id) return undefined
  return openInvitationFor(adapter, id, email)
}

export function authOptions(input: AuthOptionsInput) {
  const { database, secret, log, origins, adapter, onJoin } = input
  return {
    appName: 'etlo',
    basePath: '/auth',
    secret,
    database,
    emailAndPassword: { enabled: true, password: input.passwordHashing },
    plugins: [
      organization({
        ac: access,
        roles: ROLES,
        allowUserToCreateOrganization: async () => {
          const count = await adapter().then((db) => db.count({ model: 'organization' }))
          return count === 0
        },
        disableOrganizationDeletion: true,
      }),
      bearer(),
    ],
    trustedOrigins: (request) => ownOrigins(request).concat(origins),
    advanced: {
      useSecureCookies: input.secureCookies ?? true,
      defaultCookieAttributes: { sameSite: 'lax' },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    rateLimit: { enabled: input.rateLimit ?? true },
    // better-auth: a logger `level` makes its router log every refused request through its own logger, past
    // this one; with no baseURL it warns "Base URL is not set" at start.
    logger: {
      log: (level, message) => {
        if (message.includes('Base URL is not set')) return
        if (level === 'error') log.error(message)
        else log.warn(message)
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-up/email' || !ctx.request) return
        const { email } = ctx.body as { email?: unknown }
        if (typeof email !== 'string') return // better-auth: the endpoint validates the body after this hook
        const adapter = await getCurrentAdapter(ctx.context.adapter)
        const invitation = await invitationOf(adapter, ctx.request, email)
        if (!invitation) {
          throw new APIError('FORBIDDEN', {
            message:
              'Sign-up is by invitation: open the invitation link you were sent and sign up with the address it was sent to.',
          })
        }
        const taken = await accountExists(adapter, invitation.email)
        if (taken) {
          throw new APIError('UNPROCESSABLE_ENTITY', {
            message: `${invitation.email} already has an account: sign in with it instead, and the invitation joins it to this workspace.`,
          })
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== '/sign-up/email' || !ctx.request) return
        const created = ctx.context.newSession
        if (!created) return
        const adapter = await getCurrentAdapter(ctx.context.adapter)
        const invitation = await invitationOf(adapter, ctx.request, created.user.email)
        if (!invitation) return
        const invitee = { userId: created.user.id, email: created.user.email, sessionId: created.session.id }
        await joinByInvitation(adapter, invitation, invitee)
        onJoin?.()
      }),
    },
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const member = await adapter().then((db) => membershipOf(db, session.userId))
            if (!member) return
            return { data: { ...session, activeOrganizationId: member.organizationId } }
          },
        },
      },
    },
  } satisfies BetterAuthOptions
}

async function accountExists(adapter: Adapter, email: string) {
  const users = await adapter.count({ model: 'user', where: [{ field: 'email', value: email }] })
  return users > 0
}
