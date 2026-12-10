import type { ColorRole } from './role'
import { CHART_ROLES } from './roles/charts'
import { CHAT_ROLES } from './roles/chat'
import { CODE_ROLES } from './roles/code'
import { EDITOR_ROLES } from './roles/editor'
import { PAGE_ROLES } from './roles/page'
import { SIDEBAR_ROLES } from './roles/sidebar'
import { STATUS_ROLES } from './roles/status'

export const COLOR_ROLES = [
  ...PAGE_ROLES,
  ...SIDEBAR_ROLES,
  ...CHART_ROLES,
  ...STATUS_ROLES,
  ...CODE_ROLES,
  ...CHAT_ROLES,
  ...EDITOR_ROLES,
] as const satisfies readonly ColorRole[]

export type ColorRoleName = (typeof COLOR_ROLES)[number]['name']

const BY_NAME = new Map<string, ColorRole>(COLOR_ROLES.map((role) => [role.name, role]))

export function colorRole(name: string): ColorRole | undefined {
  return BY_NAME.get(name)
}

export interface ColorRoleGroup {
  id: 'surfaces' | 'text' | 'borders' | 'status' | 'sidebar' | 'chat' | 'code' | 'charts' | 'editor'
  title: string
  roles: readonly ColorRoleName[]
}

const names = (roles: readonly ColorRole[]) => roles.map((role) => role.name as ColorRoleName)
const pageOf = (kind: ColorRole['kind']) => names(PAGE_ROLES.filter((role) => role.kind === kind))

export const COLOR_ROLE_GROUPS: readonly ColorRoleGroup[] = [
  { id: 'surfaces', title: 'Surfaces', roles: pageOf('surface') },
  { id: 'text', title: 'Text', roles: pageOf('text') },
  { id: 'borders', title: 'Borders and lines', roles: pageOf('mark') },
  { id: 'status', title: 'Status', roles: names(STATUS_ROLES) },
  { id: 'sidebar', title: 'Sidebar', roles: names(SIDEBAR_ROLES) },
  { id: 'chat', title: 'Chat', roles: names(CHAT_ROLES) },
  { id: 'code', title: 'Code', roles: names(CODE_ROLES) },
  { id: 'charts', title: 'Charts', roles: names(CHART_ROLES) },
  { id: 'editor', title: 'Dashboard editor', roles: names(EDITOR_ROLES) },
]
