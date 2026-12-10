import type { Auth } from './better-auth.ts'
import type { Adapter, MemberRow } from './members.ts'
import type { Principal, Role } from './principal.ts'

export interface AccountProfile {
  id: string
  name: string
  email: string
  role: Role
  hasSession: boolean
}

export interface AccountCaller {
  kind: 'local' | 'member'
  principal: Principal
  credential: Request
}

export interface ChangePasswordInput {
  currentPassword: string
  newPassword: string
  revokeOtherSessions?: boolean
}

interface UserRecord {
  id: string
  name: string
  email: string
}

async function resolveOwnerUserId(adapter: Adapter): Promise<string> {
  const owner = await adapter.findOne<MemberRow>({
    model: 'member',
    where: [{ field: 'role', value: 'owner' }],
  })
  if (!owner) throw new Error('Finish account setup before managing this account.')
  return owner.userId
}

async function resolveTarget(adapter: Adapter, caller: AccountCaller): Promise<AccountProfile> {
  const userId = caller.kind === 'local' ? await resolveOwnerUserId(adapter) : caller.principal.subject.id
  const user = await adapter.findOne<UserRecord>({
    model: 'user',
    where: [{ field: 'id', value: userId }],
  })
  if (!user) throw new Error('This account no longer exists.')
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: caller.kind === 'local' ? 'owner' : caller.principal.role,
    hasSession: caller.kind === 'member',
  }
}

export async function readAccountProfile(adapter: Adapter, caller: AccountCaller): Promise<AccountProfile> {
  return resolveTarget(adapter, caller)
}

export async function updateAccountProfile(
  auth: Auth,
  adapter: Adapter,
  caller: AccountCaller,
  name: string,
): Promise<AccountProfile> {
  const target = await resolveTarget(adapter, caller)
  const ctx = await auth.$context
  await ctx.internalAdapter.updateUser(target.id, { name })
  return { ...target, name }
}

export async function changeAccountPassword(
  auth: Auth,
  adapter: Adapter,
  caller: AccountCaller,
  input: ChangePasswordInput,
): Promise<{ headers?: Headers }> {
  if (caller.kind === 'member') {
    const result = await auth.api.changePassword({
      body: {
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
        revokeOtherSessions: input.revokeOtherSessions,
      },
      headers: caller.credential.headers,
      returnHeaders: true,
    })
    return { headers: result.headers }
  }
  const target = await resolveTarget(adapter, caller)
  const ctx = await auth.$context
  const credential = await ctx.internalAdapter.findCredentialAccount(target.id)
  if (!credential?.password) {
    throw new Error('This account does not have a password to change.')
  }
  const matches = await ctx.password.verify({
    hash: credential.password,
    password: input.currentPassword,
  })
  if (!matches) throw new Error('Current password is incorrect.')
  const passwordHash = await ctx.password.hash(input.newPassword)
  await ctx.internalAdapter.updateAccount(credential.id, { password: passwordHash })
  if (input.revokeOtherSessions) {
    await ctx.internalAdapter.deleteUserSessions(target.id)
  }
  return {}
}

export async function revokeAccountSessions(
  auth: Auth,
  adapter: Adapter,
  caller: AccountCaller,
): Promise<{ ok: true }> {
  if (caller.kind === 'member') {
    await auth.api.revokeOtherSessions({ headers: caller.credential.headers })
    return { ok: true }
  }
  const target = await resolveTarget(adapter, caller)
  const ctx = await auth.$context
  await ctx.internalAdapter.deleteUserSessions(target.id)
  return { ok: true }
}
