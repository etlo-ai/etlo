import { timingSafeEqual } from 'node:crypto'

export type Role = 'viewer' | 'member' | 'admin' | 'owner'

export type Permission = 'read' | 'edit' | 'manage' | 'own'

export interface Principal {
  subject: { id: string; name: string; email?: string }
  role: Role
}

export type SessionUse = 'activity' | 'recheck'

export interface Authenticator {
  authenticate(request: Request, use: SessionUse): Promise<Principal | null>
}

const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 }
const NEEDED: Record<Permission, number> = { read: 0, edit: 1, manage: 2, own: 3 }

const LOWEST_ROLE: Record<Permission, Role> = {
  read: 'viewer',
  edit: 'member',
  manage: 'admin',
  own: 'owner',
}

export function can(role: Role, permission: Permission) {
  return RANK[role] >= NEEDED[permission]
}

export function lowerRole(a: Role, b: Role): Role {
  return RANK[a] <= RANK[b] ? a : b
}

export class PermissionDenied extends Error {
  constructor(
    readonly permission: Permission,
    readonly role: Role,
  ) {
    super(
      `This needs the ${LOWEST_ROLE[permission]} role or higher (you are a ${role}). Ask a workspace ${
        permission === 'own' ? 'owner' : 'admin'
      }.`,
    )
    this.name = 'PermissionDenied'
  }
}

export class NotAMember extends Error {
  constructor() {
    super('Your account is not a member of this workspace. Ask an admin to invite you.')
    this.name = 'NotAMember'
  }
}

export function assertPermission(principal: Principal, permission: Permission) {
  if (!can(principal.role, permission)) throw new PermissionDenied(permission, principal.role)
}

export function tokenAuthenticator(token: string, subject: Principal['subject']): Authenticator {
  const expected = Buffer.from(`Bearer ${token}`)
  return {
    async authenticate(request) {
      const provided = Buffer.from(request.headers.get('authorization') ?? '')
      const matches = provided.length === expected.length && timingSafeEqual(provided, expected)
      if (!matches) return null
      return { subject, role: 'owner' }
    },
  }
}

export function chain(...authenticators: Authenticator[]): Authenticator {
  return {
    async authenticate(request, use) {
      for (const authenticator of authenticators) {
        const principal = await authenticator.authenticate(request, use)
        if (principal) return principal
      }
      return null
    },
  }
}
