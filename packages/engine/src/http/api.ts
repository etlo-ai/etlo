import { z } from 'zod'
import manifest from '../../package.json' with { type: 'json' }
import { agentSettingsInputSchema } from '../agent/providers.ts'
import { NoAccounts } from '../auth/accounts.ts'
import { roleSchema } from '../auth/members.ts'
import { publishConnectorInputSchema } from '../community/community-publisher.ts'
import { connectorTestSettingsSchema } from '../connectors/registry.ts'
import { readerSchema } from '../shared/readers.ts'
import {
  addFromCommunityInputSchema,
  createSourceInputSchema,
  draftInputSchema,
  editSourceInputSchema,
  fieldOptionsInputSchema,
  sourceHostsInputSchema,
  undoTargetSchema,
} from '../engine.ts'
import { browseInputSchema } from '../query/browse.ts'
import { accessTokenRoutes } from './access-token-routes.ts'
import { accountRoutes } from './account-routes.ts'
import { setupInputSchema } from './api-params.ts'
import { dashboardRoutes } from './dashboard-routes.ts'
import { lineageRoutes } from './lineage-routes.ts'
import { metricRoutes } from './metric-routes.ts'
import { signInRoutes } from './sign-in-routes.ts'
import {
  type InputOf,
  type MatchedRoute,
  matchInTable,
  type ParamsOf,
  route,
  type RouteContext,
  type RouteDef,
  type RoutePermission,
} from './route-table.ts'

export { type MatchedRoute, type RouteContext }

const VERSION: string = manifest.version

interface Version {
  version: string
  auth: 'token' | 'session'
  setup: boolean
  secureCookies: boolean
}

function accountsOf(context: RouteContext) {
  if (!context.accounts) throw new NoAccounts()
  return context.accounts
}

export const routes = {
  ...route('GET /api/overview', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.overview(principal),
  }),
  ...dashboardRoutes,
  ...route('POST /api/sources/hosts', {
    permission: 'manage',
    input: sourceHostsInputSchema,
    handle: (engine, _params, input, _request, principal) => engine.sourceHosts(principal, input),
  }),
  ...route('POST /api/sources/options', {
    permission: 'manage',
    input: fieldOptionsInputSchema,
    noTimeout: true,
    handle: (engine, _params, input, request, principal) =>
      engine.fieldOptions(principal, input, request.signal),
  }),
  ...route('POST /api/sources/test', {
    permission: 'manage',
    input: draftInputSchema,
    noTimeout: true,
    handle: (engine, _params, input, request, principal) =>
      engine.testSource(principal, input, request.signal),
  }),
  ...route('POST /api/sources/account', {
    permission: 'manage',
    input: draftInputSchema,
    handle: (engine, _params, input, request, principal) =>
      engine.sourceAccount(principal, input, request.signal),
  }),
  ...route('POST /api/sources/tables', {
    permission: 'manage',
    input: draftInputSchema,
    noTimeout: true,
    handle: (engine, _params, input, request, principal) =>
      engine.sourceTables(principal, input, request.signal),
  }),
  ...route('POST /api/sources/streams', {
    permission: 'manage',
    input: draftInputSchema,
    noTimeout: true,
    handle: (engine, _params, input, request, principal) =>
      engine.sourceStreams(principal, input, request.signal),
  }),
  ...route('POST /api/sources/readiness', {
    permission: 'manage',
    input: draftInputSchema,
    noTimeout: true,
    handle: (engine, _params, input, request, principal) =>
      engine.sourceReadiness(principal, input, request.signal),
  }),
  ...route('POST /api/sources', {
    permission: 'manage',
    input: createSourceInputSchema,
    status: 201,
    handle: async (engine, _params, input, _request, principal) => {
      const { result } = await engine.createSource(principal, input)
      return result
    },
  }),
  ...route('GET /api/sources/:id/settings', {
    permission: 'manage',
    handle: (engine, [id], _input, _request, principal) => engine.sourceSettings(principal, id),
  }),
  ...route('PUT /api/sources/:id/settings', {
    permission: 'manage',
    input: editSourceInputSchema,
    handle: async (engine, [id], input, _request, principal) => {
      const { result, left } = await engine.editSource(principal, id, input)
      return { source: result, left }
    },
  }),
  ...route('DELETE /api/sources/:id', {
    permission: 'manage',
    input: z.object({ readers: z.array(readerSchema).optional() }),
    handle: async (engine, [id], input, _request, principal) => {
      const { left } = await engine.deleteSource(principal, id, { readers: input.readers })
      return { ok: true, left }
    },
  }),
  ...route('GET /api/sources/:id/readers', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.sourceReaders(principal, id),
  }),
  ...route('POST /api/sources/:id/sync', {
    permission: 'manage',
    status: 202,
    handle: (engine, [id], _input, _request, principal) => engine.startSync(principal, id),
  }),
  ...route('POST /api/sources/:id/resync', {
    permission: 'manage',
    status: 202,
    input: z.object({
      of: z.union([z.literal('the source'), z.object({ stream: z.string().min(1).max(200) })]),
    }),
    handle: (engine, [id], input, _request, principal) => engine.resync(principal, id, input.of),
  }),
  ...route('POST /api/sources/:id/sign-in', {
    permission: 'manage',
    noTimeout: true,
    handle: (engine, [id], _input, request, principal) => engine.signInSource(principal, id, request.signal),
  }),
  ...route('POST /api/sources/:id/stop', {
    permission: 'manage',
    status: 202,
    handle: async (engine, [id], _input, _request, principal) => {
      const stopping = engine.isSyncing(principal, id)
      void engine.stopSync(principal, id).catch(() => {})
      return { stopping }
    },
  }),
  ...route('GET /api/sources/:id/report', {
    permission: 'manage',
    input: z.object({ appVersion: z.string().min(1).max(40) }),
    handle: async (engine, [id], input, _request, principal) => {
      const report = await engine.syncReport(principal, id, input)
      return { report }
    },
  }),
  ...route('GET /api/sources/:id/repair', {
    permission: 'manage',
    input: z.object({ stream: z.string().min(1).max(200) }),
    handle: (engine, [id], input, _request, principal) => engine.repairRequest(principal, id, input.stream),
  }),
  ...route('POST /api/tick', {
    permission: 'manage',
    handle: (engine, _params, _input, _request, principal) => engine.tick(principal),
  }),
  ...route('POST /api/tables/:id/rows', {
    permission: 'read',
    input: browseInputSchema,
    handle: (engine, [table], input, _request, principal) => engine.tableRows(principal, table, input),
  }),
  ...route('POST /api/query', {
    permission: 'read',
    input: browseInputSchema.extend({ sql: z.string() }),
    handle: (engine, _params, { sql, ...input }, _request, principal) => engine.runSql(principal, sql, input),
  }),
  ...route('POST /api/query/lint', {
    permission: 'read',
    input: z.object({ sql: z.string() }),
    handle: async (engine, _params, input, _request, principal) => ({
      warnings: await engine.lintAdHocSql(principal, input.sql),
    }),
  }),
  ...route('POST /api/query/profile', {
    permission: 'read',
    input: z.object({ sql: z.string() }),
    handle: async (engine, _params, input, _request, principal) => ({
      profile: await engine.profileSql(principal, input.sql),
    }),
  }),
  ...route('GET /api/models/checks', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.allModelChecks(principal),
  }),
  ...route('GET /api/models/:id/checks', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.modelChecks(principal, id),
  }),
  ...route('GET /api/models/:id/repair', {
    permission: 'edit',
    handle: (engine, [id], _input, _request, principal) => engine.modelRepairRequest(principal, id),
  }),
  ...route('GET /api/project', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.projectSettings(principal),
  }),
  ...route('PUT /api/project', {
    permission: 'edit',
    input: z
      .object({
        timezone: z.string().optional(),
        name: z.string().nullable().optional(),
        currency: z.string().optional(),
        weekStart: z.enum(['monday', 'sunday']).optional(),
      })
      .strict(),
    handle: async (engine, _params, input, _request, principal) => {
      const { result, commit, head } = await engine.setProjectSettings(principal, input)
      return { project: result, commit, head }
    },
  }),
  ...route('GET /api/project/timezone', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.projectTimezone(principal),
  }),
  ...route('PUT /api/project/timezone', {
    permission: 'edit',
    input: z.object({ timezone: z.string() }),
    handle: async (engine, _params, input, _request, principal) => {
      const { result, commit, head } = await engine.setProjectTimezone(principal, input.timezone)
      return { timezone: result, commit, head }
    },
  }),
  ...route('GET /api/project/context', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.projectContext(principal),
  }),
  ...route('PUT /api/project/context', {
    permission: 'edit',
    input: z.object({ markdown: z.string() }),
    handle: async (engine, _params, input, _request, principal) => {
      const { result, commit, head } = await engine.saveProjectContext(principal, input.markdown)
      return { context: result, commit, head }
    },
  }),
  ...route('GET /api/schema', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.schema(principal),
  }),
  ...route('GET /api/limits', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.limits(principal),
  }),
  ...route('GET /api/engine/storage', {
    permission: 'manage',
    handle: (engine, _params, _input, _request, principal) => engine.storageStats(principal),
  }),
  ...route('POST /api/engine/compact', {
    permission: 'manage',
    noTimeout: true,
    handle: (engine, _params, _input, _request, principal) => engine.compactWarehouse(principal),
  }),
  ...route('POST /api/engine/cache/clear', {
    permission: 'manage',
    handle: (engine, _params, _input, _request, principal) => engine.clearWidgetCache(principal),
  }),
  ...route('GET /api/settings', {
    permission: 'manage',
    handle: (engine, _params, _input, _request, principal) => engine.agentSettings(principal),
  }),
  ...route('POST /api/settings', {
    permission: 'manage',
    input: agentSettingsInputSchema,
    handle: (engine, _params, input, _request, principal) => engine.updateAgentSettings(principal, input),
  }),
  ...route('PUT /api/settings/community', {
    permission: 'manage',
    input: z.object({ handle: z.string().nullable() }),
    handle: (engine, _params, input, _request, principal) =>
      engine.setCommunityHandle(principal, input.handle),
  }),
  ...route('GET /api/settings/models', {
    permission: 'manage',
    input: z.object({ provider: z.string().optional() }),
    handle: (engine, _params, input, request, principal) =>
      engine.agentModels(principal, input.provider, request.signal),
  }),
  ...signInRoutes,
  ...route('GET /api/connectors', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.connectorList(principal),
  }),
  ...route('GET /api/connectors/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.connectorDetail(principal, id),
  }),
  ...route('GET /api/connectors/:id/icon', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.connectorIcon(principal, id),
  }),
  ...route('POST /api/connectors/:id/test', {
    permission: 'manage',
    noTimeout: true,
    handle: (engine, [id], _input, request, principal) => engine.testConnector(principal, id, request.signal),
  }),
  ...route('POST /api/connectors/:id/test-settings', {
    permission: 'manage',
    input: connectorTestSettingsSchema,
    handle: (engine, [id], input, _request, principal) =>
      engine.saveConnectorTestSettings(principal, id, input),
  }),
  ...route('DELETE /api/connectors/:id', {
    permission: 'manage',
    handle: async (engine, [id], _input, _request, principal) => {
      await engine.deleteConnector(principal, id)
      return { ok: true }
    },
  }),
  ...route('POST /api/connectors/:id/update', {
    permission: 'manage',
    handle: async (engine, [id], _input, _request, principal) => {
      const { result, commit } = await engine.updateFromCommunity(principal, id)
      return { ...result, commit }
    },
  }),
  ...route('POST /api/connectors/:id/publish', {
    permission: 'manage',
    input: publishConnectorInputSchema,
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit } = await engine.publishConnector(principal, id, input)
      return { ...result, commit }
    },
  }),
  ...route('GET /api/community', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.communityList(principal),
  }),
  ...route('GET /api/community/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.communityConnector(principal, id),
  }),
  ...route('GET /api/community/:id/icon', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.communityIcon(principal, id),
  }),
  ...route('POST /api/community/:id/add', {
    permission: 'manage',
    input: addFromCommunityInputSchema,
    status: 201,
    handle: async (engine, [id], input, _request, principal) => {
      const { result, commit } = await engine.addFromCommunity(principal, id, input)
      return { source: result, commit }
    },
  }),
  ...route('GET /api/history', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.historyEntries(principal),
  }),
  ...route('GET /api/history/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.historyDiff(principal, id),
  }),
  ...route('GET /api/turns/:id/value-changes', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.keptValueChanges(principal, id),
  }),
  ...route('POST /api/undo', {
    permission: 'edit',
    input: undoTargetSchema,
    handle: (engine, _params, target, _request, principal) => engine.undo(principal, target),
  }),

  ...route('GET /api/threads', {
    permission: 'read',
    handle: (engine, _params, _input, _request, principal) => engine.threads(principal),
  }),
  ...route('GET /api/threads/:id', {
    permission: 'read',
    handle: (engine, [id], _input, _request, principal) => engine.thread(principal, id),
  }),
  ...route('DELETE /api/threads/:id', {
    permission: 'edit',
    handle: async (engine, [id], _input, _request, principal) => {
      await engine.deleteThread(principal, id)
      return { ok: true }
    },
  }),

  ...route('GET /api/version', {
    permission: 'none',
    handle: async (_engine, _params, _input, _request, _principal, { accounts }) => {
      const setup = accounts ? await accounts.needsSetup() : false
      return {
        version: VERSION,
        auth: accounts ? 'session' : 'token',
        setup,
        secureCookies: accounts?.secureCookies ?? true,
      } satisfies Version
    },
  }),
  ...route('GET /api/me', {
    permission: 'read',
    handle: async (_engine, _params, _input, _request, principal, { workspace }) => ({
      subject: principal.subject,
      role: principal.role,
      workspace,
    }),
  }),
  // better-auth: sign-up sends the new session as `set-cookie` and, with its bearer plugin, as `set-auth-token`.
  ...route('POST /api/setup', {
    permission: 'none',
    input: setupInputSchema,
    handle: async (_engine, _params, input, request, principal, context) => {
      const session = await accountsOf(context).setup(input, { principal, request })
      for (const cookie of session.headers.getSetCookie()) context.headers.append('set-cookie', cookie)
      const token = session.headers.get('set-auth-token')
      if (token) context.headers.set('set-auth-token', token)
      return { ok: true as const }
    },
  }),
  ...route('GET /api/members', {
    permission: 'manage',
    handle: (_engine, _params, _input, _request, _principal, context) => accountsOf(context).members.list(),
  }),
  ...route('POST /api/invitations', {
    permission: 'manage',
    input: z.object({
      email: z
        .string()
        .trim()
        .toLowerCase()
        .pipe(z.email({ error: 'must be an email address, such as bob@example.com' })),
      role: roleSchema,
    }),
    status: 201,
    handle: (_engine, _params, input, _request, principal, context) =>
      accountsOf(context).members.invite(principal, input),
  }),
  ...route('POST /api/invitations/:id/accept', {
    permission: 'none',
    handle: (_engine, [id], _input, _request, _principal, context) =>
      accountsOf(context).acceptInvitation(id, context.credential),
  }),
  ...route('DELETE /api/invitations/:id', {
    permission: 'manage',
    handle: (_engine, [id], _input, _request, _principal, context) =>
      accountsOf(context).members.cancelInvitation(id),
  }),
  ...route('PUT /api/members/:id/role', {
    permission: 'manage',
    input: z.object({ role: roleSchema }),
    handle: (_engine, [id], input, _request, principal, context) =>
      accountsOf(context).members.setRole(principal, id, input.role),
  }),
  ...route('DELETE /api/members/:id', {
    permission: 'manage',
    handle: (_engine, [id], _input, _request, principal, context) =>
      accountsOf(context).members.remove(principal, id),
  }),
  ...accessTokenRoutes,
  ...accountRoutes,
  ...lineageRoutes,
  ...metricRoutes,
}

type Routes = typeof routes
export type RouteKey = keyof Routes
export type RouteParams<K extends RouteKey> = ParamsOf<K>
export type RouteInput<K extends RouteKey> =
  Routes[K] extends RouteDef<string[], infer Schema extends z.ZodType | undefined, unknown, RoutePermission>
    ? InputOf<Schema>
    : never
export type RouteOutput<K extends RouteKey> = Awaited<ReturnType<Routes[K]['handle']>>

// TypeScript: these entries assign here because `RouteDef.handle` is a method, whose parameters compare bivariantly.
const table: Record<string, MatchedRoute> = routes

export function matchRoute(method: string, pathname: string) {
  return matchInTable(table, method, pathname)
}
