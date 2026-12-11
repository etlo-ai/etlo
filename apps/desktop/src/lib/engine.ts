import type {
  BrowseInput,
  CreateSourceInput,
  DashboardDef,
  EngineEvent,
  FilterValues,
  RouteInput,
  RouteKey,
  RouteOutput,
  RouteParams,
} from '@etlo/engine'
import { fetchDashboardStream, type StreamDashboardOptions } from '~/lib/dashboard-stream-client'
import type { ExploreCut, ExploreRowsInput, Reader, ResyncOf, Role, SignInId } from '~/lib/engine-types'
import { subscribeEventStream } from '~/lib/event-stream-mux'
import { markUnauthorized } from '~/lib/session'

export type { StreamDashboardOptions }
export type * from '~/lib/engine-types'
type SetupInput = RouteInput<'POST /api/setup'>

export interface EngineInfo {
  url: string
  token?: string
}

declare global {
  interface Window {
    etlo?: import('~/lib/desktop').DesktopBridge
  }
}

let engine: Promise<EngineInfo> | undefined

export function getEngine() {
  engine ??= window.etlo ? window.etlo.getEngine() : Promise.resolve(servedEngine())
  return engine
}

export function reloadEngine() {
  engine = undefined
}

export function workspacePrefix() {
  const workspace = /^\/w\/([^/]+)\//.exec(location.pathname)
  return workspace ? `/w/${workspace[1]}` : ''
}

function servedEngine(): EngineInfo {
  const devUrl = import.meta.env.VITE_ENGINE_URL
  if (devUrl) return { url: devUrl, token: import.meta.env.VITE_ENGINE_TOKEN ?? 'dev' }
  return { url: `${location.origin}${workspacePrefix()}` }
}

type CallArgs<K extends RouteKey> = [RouteInput<K>] extends [undefined]
  ? [params: RouteParams<K>]
  : [params: RouteParams<K>, input: RouteInput<K>]

function fillPath(pattern: string, params: readonly string[]) {
  const ids = [...params]
  return pattern.replaceAll(':id', () => {
    const id = ids.shift()
    if (id === undefined) throw new Error(`Missing :id parameter for route ${pattern}`)
    return encodeURIComponent(id)
  })
}

function queryString(input: unknown) {
  const entries = Object.entries(input as Record<string, unknown>)
  const search = new URLSearchParams()
  for (const [name, value] of entries) {
    if (value === undefined) continue
    search.set(name, typeof value === 'string' ? value : JSON.stringify(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

export class EngineError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'EngineError'
  }
}

interface CallOptions {
  ifMatch?: string
  bearer?: string
}

function call<K extends RouteKey>(key: K, ...args: CallArgs<K>): Promise<RouteOutput<K>> {
  const [params, input] = args as [params: readonly string[], input?: unknown]
  return send(key, params, input)
}

function send<K extends RouteKey>(
  key: K,
  params: readonly string[],
  input: unknown,
  options: CallOptions = {},
): Promise<RouteOutput<K>> {
  const space = key.indexOf(' ')
  const method = key.slice(0, space)
  const pattern = key.slice(space + 1)
  return request(method, fillPath(pattern, params), input, options)
}

async function request<T>(
  method: string,
  path: string,
  input?: unknown,
  options: CallOptions = {},
): Promise<T> {
  const get = method === 'GET'
  const query = get && input !== undefined ? queryString(input) : ''
  const { url, token } = await getEngine()
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...engineHeaders({ token: options.bearer ?? token }),
  }
  if (options.ifMatch !== undefined) headers['if-match'] = options.ifMatch
  const response = await fetch(`${url}${path}${query}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: get || input === undefined ? undefined : JSON.stringify(input),
  })
  if (response.status === 401 && options.bearer === undefined) markUnauthorized()
  const body = await response.json()
  if (!response.ok) throw new EngineError(body.error ?? response.statusText, response.status)
  return body as T
}

// Chromium: plain http at a LAN address is no secure context, so a request there carries no Sec-Fetch-Site,
// and a same-origin GET no Origin.
export function engineHeaders({ token }: Pick<EngineInfo, 'token'>): Record<string, string> {
  const headers: Record<string, string> = { 'x-requested-with': 'fetch' }
  if (token !== undefined) headers.authorization = `Bearer ${token}`
  return headers
}

export function subscribeEvents(onEvent: (event: EngineEvent) => void) {
  return subscribeEventStream({
    getEndpoint: async () => {
      const info = await getEngine()
      return { url: info.url, headers: engineHeaders(info) }
    },
    fetch: (url, init) => fetch(url, init),
    onEvent,
    onUnauthorized: markUnauthorized,
  })
}

async function streamDashboard(id: string, filters: FilterValues, options: StreamDashboardOptions) {
  const info = await getEngine()
  await fetchDashboardStream(
    info.url,
    engineHeaders(info),
    id,
    filters,
    options,
    (message, status) => new EngineError(message, status),
  )
}

export const client = {
  overview: () => call('GET /api/overview', []),
  dashboard: (id: string, filters: FilterValues) =>
    call('GET /api/dashboards/:id', [id], { filters: Object.keys(filters).length > 0 ? filters : undefined }),
  streamDashboard,
  drafts: {
    get: (id: string, filters: FilterValues) =>
      call('GET /api/dashboards/:id/draft', [id], {
        filters: Object.keys(filters).length > 0 ? filters : undefined,
      }),
    replace: (id: string, definition: DashboardDef, ifMatch?: string) =>
      send('PUT /api/dashboards/:id/draft', [id], definition, { ifMatch }),
    save: (id: string) => call('POST /api/dashboards/:id/draft/save', [id]),
    discard: (id: string) => call('DELETE /api/dashboards/:id/draft', [id]),
  },
  filterOptions: (dashboardId: string, filters?: FilterValues) =>
    call('GET /api/dashboards/:id/filter-options', [dashboardId], {
      filters: filters && Object.keys(filters).length > 0 ? filters : undefined,
    }),
  widgetSql: (id: string, widgetId: string, filters?: FilterValues) =>
    call('GET /api/dashboards/:id/sql', [id], { widget: widgetId, filters }),
  explore: (id: string, cut: ExploreCut) => call('POST /api/dashboards/:id/explore', [id], cut),
  exploreRows: (id: string, input: ExploreRowsInput) =>
    call('POST /api/dashboards/:id/explore/rows', [id], input),
  editTextBlock: (id: string, blockId: string, markdown: string, ifMatch?: string) =>
    send('PUT /api/dashboards/:id/blocks/:id', [id, blockId], { markdown }, { ifMatch }),
  renameDashboard: (id: string, title: string) => call('PUT /api/dashboards/:id/title', [id], { title }),
  duplicateDashboard: (id: string) => call('POST /api/dashboards/:id/duplicate', [id]),
  moveDashboardToFolder: (id: string, folderId: string | null) =>
    call('PUT /api/dashboards/:id/folder', [id], { folderId }),
  dashboardFolders: {
    create: (input: { name: string; color?: string; dashboardId?: string }) =>
      call('POST /api/dashboard-folders', [], input),
    update: (id: string, input: { name?: string; color?: string | null }) =>
      call('PUT /api/dashboard-folders/:id', [id], input),
    delete: (id: string) => call('DELETE /api/dashboard-folders/:id', [id]),
  },
  deleteDashboard: (id: string) => call('DELETE /api/dashboards/:id', [id]),
  sources: {
    hosts: (input: RouteInput<'POST /api/sources/hosts'>) => call('POST /api/sources/hosts', [], input),
    options: (input: RouteInput<'POST /api/sources/options'>) => call('POST /api/sources/options', [], input),
    account: (input: RouteInput<'POST /api/sources/account'>) => call('POST /api/sources/account', [], input),
    test: (input: RouteInput<'POST /api/sources/test'>) => call('POST /api/sources/test', [], input),
    tables: (input: RouteInput<'POST /api/sources/tables'>) => call('POST /api/sources/tables', [], input),
    streams: (input: RouteInput<'POST /api/sources/streams'>) => call('POST /api/sources/streams', [], input),
    readiness: (input: RouteInput<'POST /api/sources/readiness'>) =>
      call('POST /api/sources/readiness', [], input),
    create: (input: CreateSourceInput) => call('POST /api/sources', [], input),
    settings: (id: string) => call('GET /api/sources/:id/settings', [id]),
    edit: (id: string, input: RouteInput<'PUT /api/sources/:id/settings'>) =>
      call('PUT /api/sources/:id/settings', [id], input),
    delete: (id: string, readers: Reader[]) => call('DELETE /api/sources/:id', [id], { readers }),
    readers: (id: string) => call('GET /api/sources/:id/readers', [id]),
    sync: (id: string) => call('POST /api/sources/:id/sync', [id]),
    stopSync: (id: string) => call('POST /api/sources/:id/stop', [id]),
    resync: (id: string, of: ResyncOf) => call('POST /api/sources/:id/resync', [id], { of }),
    signIn: (id: string) => call('POST /api/sources/:id/sign-in', [id]),
    repair: (id: string, stream: string) => call('GET /api/sources/:id/repair', [id], { stream }),
    report: (id: string, appVersion: string) => call('GET /api/sources/:id/report', [id], { appVersion }),
  },
  tableRows: (table: string, input: BrowseInput) => call('POST /api/tables/:id/rows', [table], input),
  projectLineage: () => call('GET /api/lineage', []),
  tableLineage: (table: string, column?: string) =>
    call('GET /api/tables/:id/lineage', [table], column ? { column } : {}),
  models: {
    checks: () => call('GET /api/models/checks', []),
    modelChecks: (name: string) => call('GET /api/models/:id/checks', [name]),
    repair: (name: string) => call('GET /api/models/:id/repair', [name]),
  },
  metrics: {
    list: () => call('GET /api/metrics', []),
    readers: (id: string) => call('GET /api/metrics/:id/readers', [id]),
    delete: (id: string, readers?: Reader[]) =>
      call('DELETE /api/metrics/:id', [id], readers === undefined ? {} : { readers }),
    explore: (id: string, cut: RouteInput<'POST /api/metrics/:id/explore'>) =>
      call('POST /api/metrics/:id/explore', [id], cut),
    exploreRows: (id: string, input: RouteInput<'POST /api/metrics/:id/explore/rows'>) =>
      call('POST /api/metrics/:id/explore/rows', [id], input),
    queryBatch: (queries: RouteInput<'POST /api/metrics/query-batch'>['queries']) =>
      call('POST /api/metrics/query-batch', [], { queries }),
    query: (() => {
      type QueryIn = RouteInput<'POST /api/metrics/:id/query'>
      type QueryOut = RouteOutput<'POST /api/metrics/:id/query'>
      interface Pending {
        id: string
        input: QueryIn
        resolve: (value: QueryOut) => void
        reject: (error: unknown) => void
      }
      const MAX_BATCH = 64
      let queue: Pending[] = []
      let scheduled = false
      const flush = () => {
        scheduled = false
        const taken = queue
        queue = []
        if (taken.length === 0) return
        const [only] = taken
        if (taken.length === 1 && only) {
          void call('POST /api/metrics/:id/query', [only.id], only.input).then(only.resolve, only.reject)
          return
        }
        for (let offset = 0; offset < taken.length; offset += MAX_BATCH) {
          const slice = taken.slice(offset, offset + MAX_BATCH)
          void call('POST /api/metrics/query-batch', [], {
            queries: slice.map((item) => ({ ...item.input, metric: item.id })),
          }).then(
            ({ results }) => {
              for (const [idx, item] of slice.entries()) {
                const outcome = results[idx]
                if (!outcome) item.reject(new Error('Missing metric batch result'))
                else if (outcome.ok) item.resolve(outcome.result)
                else item.reject(new EngineError(outcome.error, outcome.status))
              }
            },
            (error) => {
              for (const item of slice) item.reject(error)
            },
          )
        }
      }
      return (id: string, input: QueryIn): Promise<QueryOut> =>
        new Promise<QueryOut>((resolve, reject) => {
          queue.push({ id, input, resolve, reject })
          if (!scheduled) {
            scheduled = true
            queueMicrotask(flush)
          }
        })
    })(),
  },
  query: (sql: string, input: BrowseInput) => call('POST /api/query', [], { sql, ...input }),
  lintQuery: (sql: string) => call('POST /api/query/lint', [], { sql }),
  profileQuery: (sql: string) => call('POST /api/query/profile', [], { sql }),
  schema: () => call('GET /api/schema', []),
  project: {
    get: () => call('GET /api/project', []),
    set: (input: RouteInput<'PUT /api/project'>) => call('PUT /api/project', [], input),
  },
  projectTimezone: {
    get: () => call('GET /api/project/timezone', []),
    set: (timezone: string) => call('PUT /api/project/timezone', [], { timezone }),
  },
  projectContext: {
    get: () => call('GET /api/project/context', []),
    save: (markdown: string) => call('PUT /api/project/context', [], { markdown }),
  },
  settings: {
    get: () => call('GET /api/settings', []),
    set: (input: RouteInput<'POST /api/settings'>) => call('POST /api/settings', [], input),
    models: (provider: string) => call('GET /api/settings/models', [], { provider }),
    setCommunityHandle: (handle: string | null) => call('PUT /api/settings/community', [], { handle }),
  },
  signIns: {
    status: () => call('GET /api/sign-ins', []),
    signIn: (id: SignInId) => call('POST /api/sign-ins/:id/sign-in', [id]),
    signInWithPlan: (id: SignInId) => call('POST /api/sign-ins/:id/sign-in-with-plan', [id]),
    cancel: (id: SignInId) => call('POST /api/sign-ins/:id/cancel', [id]),
  },
  connectors: {
    list: () => call('GET /api/connectors', []),
    get: (id: string) => call('GET /api/connectors/:id', [id]),
    icon: (id: string) => call('GET /api/connectors/:id/icon', [id]),
    test: (id: string) => call('POST /api/connectors/:id/test', [id]),
    saveTestSettings: (id: string, settings: RouteInput<'POST /api/connectors/:id/test-settings'>) =>
      call('POST /api/connectors/:id/test-settings', [id], settings),
    delete: (id: string) => call('DELETE /api/connectors/:id', [id]),
    publish: (id: string, input: RouteInput<'POST /api/connectors/:id/publish'>) =>
      call('POST /api/connectors/:id/publish', [id], input),
    updateFromCommunity: (id: string) => call('POST /api/connectors/:id/update', [id]),
  },
  community: {
    list: () => call('GET /api/community', []),
    get: (id: string) => call('GET /api/community/:id', [id]),
    icon: (id: string) => call('GET /api/community/:id/icon', [id]),
    add: (id: string, input: RouteInput<'POST /api/community/:id/add'>) =>
      call('POST /api/community/:id/add', [id], input),
  },
  history: {
    list: () => call('GET /api/history', []),
    diff: (id: string) => call('GET /api/history/:id', [id]),
  },
  turns: {
    valueChanges: (id: string) => call('GET /api/turns/:id/value-changes', [id]),
  },
  undo: (target: RouteInput<'POST /api/undo'>) => call('POST /api/undo', [], target),
  threads: {
    list: () => call('GET /api/threads', []),
    get: (id: string) => call('GET /api/threads/:id', [id]),
    delete: (id: string) => call('DELETE /api/threads/:id', [id]),
  },
  version: () => call('GET /api/version', []),
  limits: () => call('GET /api/limits', []),
  engineStorage: {
    get: () => call('GET /api/engine/storage', []),
    compact: () => call('POST /api/engine/compact', []),
    clearCache: () => call('POST /api/engine/cache/clear', []),
  },
  me: () => call('GET /api/me', []),
  account: {
    get: () => call('GET /api/account', []),
    updateProfile: (name: string) => call('PUT /api/account/profile', [], { name }),
    changePassword: (input: RouteInput<'POST /api/account/password'>) =>
      call('POST /api/account/password', [], input),
    revokeSessions: () => call('POST /api/account/revoke-sessions', []),
  },
  setup: (input: SetupInput, setupToken?: string) =>
    send('POST /api/setup', [], input, { bearer: setupToken }),
  members: {
    list: () => call('GET /api/members', []),
    setRole: (memberId: string, role: Role) => call('PUT /api/members/:id/role', [memberId], { role }),
    remove: (memberId: string) => call('DELETE /api/members/:id', [memberId]),
  },
  invitations: {
    create: (email: string, role: Role) => call('POST /api/invitations', [], { email, role }),
    cancel: (id: string) => call('DELETE /api/invitations/:id', [id]),
    accept: (id: string) => call('POST /api/invitations/:id/accept', [id]),
  },
  accessTokens: {
    list: () => call('GET /api/access-tokens', []),
    create: (name: string) => call('POST /api/access-tokens', [], { name }),
    revoke: (id: string) => call('DELETE /api/access-tokens/:id', [id]),
  },
}
