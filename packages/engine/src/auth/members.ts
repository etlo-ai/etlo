import type { DBTransactionAdapter } from 'better-auth/types'
import { z } from 'zod'
import { assertPermission, type Principal, type Role } from './principal.ts'

export const roleSchema = z.enum(['viewer', 'member', 'admin', 'owner'])

export interface InviteInput {
  email: string
  role: Role
}

export type Adapter = Pick<
  DBTransactionAdapter,
  'count' | 'findOne' | 'findMany' | 'create' | 'update' | 'delete'
>

export interface MemberRow {
  id: string
  organizationId: string
  userId: string
  role: string
  createdAt: Date
}

export interface InvitationRow {
  id: string
  organizationId: string
  email: string
  role: string | null
  status: string
  expiresAt: Date
  createdAt: Date
  inviterId: string
}

interface UserRow {
  id: string
  name: string
  email: string
}

export interface Invitee {
  userId: string
  email: string
  sessionId: string
}

interface OrganizationRow {
  id: string
}

const ROLES_BY_RANK: Role[] = ['owner', 'admin', 'member', 'viewer']

const INVITATION_TTL_MS = 48 * 60 * 60 * 1000

// better-auth: the adapter's findMany returns at most 100 rows unless given a limit.
const LIST_LIMIT = 10_000

function roleNamed(column: string | null) {
  const names = (column ?? '').split(',').map((name) => name.trim())
  return ROLES_BY_RANK.find((role) => names.includes(role))
}

export const roleOf = (member: MemberRow) => roleNamed(member.role)

const invitedRole = (invitation: InvitationRow) => roleNamed(invitation.role) ?? 'member'

export function membershipOf(adapter: Adapter, userId: string) {
  return adapter.findOne<MemberRow>({ model: 'member', where: [{ field: 'userId', value: userId }] })
}

async function openInvitation(adapter: Adapter, id: string) {
  const row = await adapter.findOne<InvitationRow>({
    model: 'invitation',
    where: [{ field: 'id', value: id }],
  })
  if (!row || row.status !== 'pending') return undefined
  return new Date(row.expiresAt) > new Date() ? row : undefined
}

export async function openInvitationFor(adapter: Adapter, id: string, email: string) {
  const invitation = await openInvitation(adapter, id)
  if (!invitation || invitation.email !== email.toLowerCase()) return undefined
  return invitation
}

async function openInvitations(adapter: Adapter, email?: string) {
  const where = [{ field: 'status', value: 'pending' }]
  if (email !== undefined) where.push({ field: 'email', value: email.toLowerCase() })
  const rows = await adapter.findMany<InvitationRow>({
    model: 'invitation',
    where,
    limit: LIST_LIMIT,
    sortBy: { field: 'createdAt', direction: 'desc' },
  })
  const now = new Date()
  return rows.filter((row) => new Date(row.expiresAt) > now)
}

export async function joinByInvitation(adapter: Adapter, invitation: InvitationRow, invitee: Invitee) {
  await adapter.create<MemberRow>({
    model: 'member',
    data: {
      organizationId: invitation.organizationId,
      userId: invitee.userId,
      role: invitedRole(invitation),
      createdAt: new Date(),
    },
  })
  await adapter.update({
    model: 'invitation',
    where: [{ field: 'id', value: invitation.id }],
    update: { status: 'accepted' },
  })
  await adapter.update({
    model: 'session',
    where: [{ field: 'id', value: invitee.sessionId }],
    update: { activeOrganizationId: invitation.organizationId },
  })
}

export class InvitationRefused extends Error {
  constructor(email: string) {
    super(
      `This invitation isn't open for ${email}: it may have been used, cancelled or sent to another address. ` +
        'Sign in with the address it was sent to, or ask an admin for a new invitation.',
    )
    this.name = 'InvitationRefused'
  }
}

class SetupNeeded extends Error {
  constructor() {
    super('This engine has no owner yet: run setup first, then invite people.')
    this.name = 'SetupNeeded'
  }
}

export class Members {
  private readonly listeners = new Set<() => void>()
  private accepting: Promise<unknown> = Promise.resolve()

  constructor(private readonly adapter: () => Promise<Adapter>) {}

  onChange(listener: () => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  announce() {
    for (const listener of this.listeners) listener()
  }

  async list() {
    const adapter = await this.adapter()
    const members = await adapter.findMany<MemberRow>({
      model: 'member',
      limit: LIST_LIMIT,
      sortBy: { field: 'createdAt', direction: 'asc' },
    })
    const users = await this.usersOf(adapter, members)
    const invitations = await openInvitations(adapter)
    return {
      members: members.flatMap((member) => {
        const user = users.get(member.userId)
        const role = roleOf(member)
        if (!user || !role) return []
        return [
          {
            id: member.id,
            userId: member.userId,
            name: user.name,
            email: user.email,
            role,
            createdAt: new Date(member.createdAt).toISOString(),
          },
        ]
      }),
      invitations: invitations.map((invitation) => ({
        id: invitation.id,
        email: invitation.email,
        role: invitedRole(invitation),
        expiresAt: new Date(invitation.expiresAt).toISOString(),
        createdAt: new Date(invitation.createdAt).toISOString(),
      })),
    }
  }

  async invite(by: Principal, input: InviteInput) {
    if (input.role === 'owner') assertPermission(by, 'own')
    const email = input.email
    const adapter = await this.adapter()
    const organization = await this.organizationOf(adapter)
    const user = await adapter.findOne<UserRow>({ model: 'user', where: [{ field: 'email', value: email }] })
    if (user && (await membershipOf(adapter, user.id))) {
      throw new Error(`${email} is already a member; change their role in the member list instead.`)
    }
    const open = await openInvitations(adapter, email)
    if (open.length > 0) {
      throw new Error(`${email} already has an open invitation; cancel it to send a new one.`)
    }
    const now = new Date()
    const created = await adapter.create<InvitationRow>({
      model: 'invitation',
      data: {
        organizationId: organization.id,
        email,
        role: input.role,
        status: 'pending',
        expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
        createdAt: now,
        inviterId: await this.inviterIdFor(adapter, by),
      },
    })
    this.announce()
    return { id: created.id, email, role: input.role, expiresAt: new Date(created.expiresAt).toISOString() }
  }

  async accept(invitee: Invitee, invitationId: string) {
    const run = this.accepting.catch(() => undefined).then(() => this.join(invitee, invitationId))
    this.accepting = run
    return run
  }

  async cancelInvitation(id: string) {
    const adapter = await this.adapter()
    const invitation = await openInvitation(adapter, id)
    if (!invitation) {
      throw new Error(`No open invitation has the id ${id}; it may have been used or cancelled.`)
    }
    await adapter.update({
      model: 'invitation',
      where: [{ field: 'id', value: id }],
      update: { status: 'canceled' },
    })
    this.announce()
    return { ok: true as const }
  }

  async setRole(by: Principal, memberId: string, role: Role) {
    const adapter = await this.adapter()
    const target = await this.memberById(adapter, memberId)
    if (target.userId === by.subject.id) {
      throw new Error("You can't change your own role. Ask another owner or admin to do it.")
    }
    const current = roleOf(target)
    if (role === 'owner' || current === 'owner') assertPermission(by, 'own')
    if (current === 'owner' && role !== 'owner') await this.assertAnotherOwner(adapter, target)
    await adapter.update({ model: 'member', where: [{ field: 'id', value: memberId }], update: { role } })
    this.announce()
    return { ok: true as const }
  }

  async remove(by: Principal, memberId: string) {
    const adapter = await this.adapter()
    const target = await this.memberById(adapter, memberId)
    if (target.userId === by.subject.id) {
      throw new Error("You can't remove yourself. Ask another owner or admin to do it.")
    }
    if (roleOf(target) === 'owner') {
      assertPermission(by, 'own')
      await this.assertAnotherOwner(adapter, target)
    }
    await adapter.delete({ model: 'member', where: [{ field: 'id', value: memberId }] })
    this.announce()
    return { ok: true as const }
  }

  private async join(invitee: Invitee, invitationId: string) {
    const adapter = await this.adapter()
    const member = await membershipOf(adapter, invitee.userId)
    const current = member ? roleOf(member) : undefined
    if (current) return { role: current }
    const invitation = await openInvitationFor(adapter, invitationId, invitee.email)
    if (!invitation) throw new InvitationRefused(invitee.email)
    await joinByInvitation(adapter, invitation, invitee)
    this.announce()
    return { role: invitedRole(invitation) }
  }

  private async memberById(adapter: Adapter, id: string) {
    const member = await adapter.findOne<MemberRow>({ model: 'member', where: [{ field: 'id', value: id }] })
    if (!member) throw new Error(`No member has the id ${id}; reload the member list.`)
    return member
  }

  private async usersOf(adapter: Adapter, members: MemberRow[]) {
    if (members.length === 0) return new Map<string, UserRow>()
    const users = await adapter.findMany<UserRow>({
      model: 'user',
      where: [{ field: 'id', operator: 'in', value: members.map((member) => member.userId) }],
      limit: LIST_LIMIT,
    })
    return new Map(users.map((user) => [user.id, user]))
  }

  private async organizationOf(adapter: Adapter) {
    const organization = await adapter.findOne<OrganizationRow>({ model: 'organization', where: [] })
    if (!organization) throw new SetupNeeded()
    return organization
  }

  private async inviterIdFor(adapter: Adapter, by: Principal) {
    const own = await membershipOf(adapter, by.subject.id)
    if (own) return own.userId
    const owners = await this.owners(adapter)
    const first = owners[0]
    if (!first) throw new SetupNeeded()
    return first.userId
  }

  private async owners(adapter: Adapter) {
    const members = await adapter.findMany<MemberRow>({
      model: 'member',
      limit: LIST_LIMIT,
      sortBy: { field: 'createdAt', direction: 'asc' },
    })
    return members.filter((member) => roleOf(member) === 'owner')
  }

  private async assertAnotherOwner(adapter: Adapter, target: MemberRow) {
    const owners = await this.owners(adapter)
    const others = owners.filter((owner) => owner.id !== target.id)
    if (others.length === 0) {
      throw new Error('This is the only owner. Make someone else an owner first.')
    }
  }
}
