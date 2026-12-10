import { z } from 'zod'
import { NoAccounts } from '../auth/accounts.ts'
import type { Principal } from '../auth/principal.ts'
import { creatorKindOf, route, type RouteContext } from './route-table.ts'

function accountsOf(context: RouteContext) {
  if (!context.accounts) throw new NoAccounts()
  return context.accounts
}

async function callerOf(principal: Principal, context: RouteContext) {
  return {
    kind: await creatorKindOf(context),
    principal,
    credential: context.credential,
  }
}

export const accountRoutes = {
  ...route('GET /api/account', {
    permission: 'read',
    handle: async (_engine, _params, _input, _request, principal, context) =>
      accountsOf(context).accountProfile(await callerOf(principal, context)),
  }),
  ...route('PUT /api/account/profile', {
    permission: 'read',
    input: z.object({ name: z.string().trim().min(1).max(80) }),
    handle: async (_engine, _params, { name }, _request, principal, context) =>
      accountsOf(context).updateAccountProfile(await callerOf(principal, context), name),
  }),
  ...route('POST /api/account/password', {
    permission: 'read',
    input: z.object({
      currentPassword: z.string().min(1).max(128),
      newPassword: z.string().min(8).max(128),
      revokeOtherSessions: z.boolean().optional(),
    }),
    handle: async (_engine, _params, input, _request, principal, context) => {
      const result = await accountsOf(context).changeAccountPassword(
        await callerOf(principal, context),
        input,
      )
      if (result.headers) {
        for (const cookie of result.headers.getSetCookie()) context.headers.append('set-cookie', cookie)
        const token = result.headers.get('set-auth-token')
        if (token) context.headers.set('set-auth-token', token)
      }
      return { ok: true as const }
    },
  }),
  ...route('POST /api/account/revoke-sessions', {
    permission: 'read',
    handle: async (_engine, _params, _input, _request, principal, context) =>
      accountsOf(context).revokeAccountSessions(await callerOf(principal, context)),
  }),
}
