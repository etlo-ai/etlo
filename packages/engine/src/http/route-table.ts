import { z } from 'zod'
import type { Accounts } from '../auth/accounts.ts'
import type { Authenticator, Permission, Principal } from '../auth/principal.ts'
import type { AccessTokenCreatorKind } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'

export type ParamsOf<K extends string> = K extends `${string}:id${infer Rest}`
  ? [string, ...ParamsOf<Rest>]
  : []

export type InputOf<S> = S extends z.ZodType ? z.output<S> : undefined

export type RoutePermission = Permission | 'none'

type PrincipalOf<P extends RoutePermission> = P extends 'none' ? Principal | null : Principal

export interface RouteContext {
  workspace: { id: string; name: string }
  accounts: Accounts | undefined
  headers: Headers
  credential: Request
  launchToken: Authenticator | undefined
}

export async function creatorKindOf(context: RouteContext): Promise<AccessTokenCreatorKind> {
  if (!context.accounts) return 'local'
  const launched = await context.launchToken?.authenticate(context.credential, 'activity')
  return launched ? 'local' : 'member'
}

export interface RouteDef<
  Params extends string[],
  Schema extends z.ZodType | undefined,
  Output,
  P extends RoutePermission = Permission,
> {
  permission: P
  input?: Schema
  status?: 201 | 202
  // Bun: Bun.serve drops a request idle for 10 s, its default idleTimeout, unless server.timeout(request, 0) lifts it.
  noTimeout?: boolean
  // TypeScript: a method's parameters compare bivariantly and a function property's don't (strictFunctionTypes), so an
  // entry with its precise tuple and input assigns to `MatchedRoute`.
  handle(
    engine: Engine,
    params: Params,
    input: InputOf<Schema>,
    request: Request,
    principal: PrincipalOf<P>,
    context: RouteContext,
  ): Promise<Output>
}

export interface MatchedRoute {
  permission: RoutePermission
  input?: z.ZodType
  status?: 201 | 202
  noTimeout?: boolean
  handle(
    engine: Engine,
    params: string[],
    input: unknown,
    request: Request,
    principal: Principal | null,
    context: RouteContext,
  ): Promise<unknown>
}

export function route<
  K extends string,
  Output,
  Schema extends z.ZodType | undefined = undefined,
  P extends RoutePermission = Permission,
>(key: K, def: RouteDef<ParamsOf<K>, Schema, Output, P>) {
  // TypeScript: a computed key of a type parameter types as an index signature, not as the one key.
  return { [key]: def } as { [Key in K]: RouteDef<ParamsOf<K>, Schema, Output, P> }
}

export function matchInTable(table: Record<string, MatchedRoute>, method: string, pathname: string) {
  const parts = pathname.split('/').filter(Boolean)
  const own = (key: string) => (Object.hasOwn(table, key) ? table[key] : undefined)
  const literal = `${method} /${parts.join('/')}`
  const literalRoute = own(literal)
  if (literalRoute) return { route: literalRoute, params: [], pattern: literal }
  if (parts.length > 5) return undefined
  const head = [
    `/${parts.slice(0, 2).join('/')}`,
    parts.length > 2 ? '/:id' : '',
    parts.length > 3 ? `/${parts[3]}` : '',
  ].join('')
  const id = (part: string | undefined) => (part === undefined ? [] : [decodeURIComponent(part)])
  if (parts.length > 4) {
    const action = `${method} ${head}/${parts[4]}`
    const actionRoute = own(action)
    if (actionRoute) return { route: actionRoute, params: id(parts[2]), pattern: action }
  }
  const normalized = `${method} ${head}${parts.length > 4 ? '/:id' : ''}`
  const normalizedRoute = own(normalized)
  if (!normalizedRoute) return undefined
  return { route: normalizedRoute, params: [...id(parts[2]), ...id(parts[4])], pattern: normalized }
}
