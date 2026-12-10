import { setSystemTime } from 'bun:test'
import { defineConnector, request, type StreamSchema } from '@etlo/connector-sdk'
import { connectorFromSpec, parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import type { LaunchTarget, SessionStart } from './connector-side/session-start.ts'
import type { Engine } from './engine.ts'
import type { Logger } from './shared/log.ts'
import {
  duckdbOf,
  hangUntilStopped,
  InProcessLauncher,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  streamRecordsOf,
  workspaceOf,
} from './testing/harness.ts'

export const limits = { stallAfterMs: 100, checkEveryMs: 10 }

const defaultBehaviour = {
  pages: 0,
  hangAt: Infinity,
  pageTakesMs: 0,
  empty: false,
  declaredWaitMs: 0,
  requestUrl: '',
  rawFetchUrl: '',
  later: false,
  hangInDiscover: false,
}

export const behaviour = { ...defaultBehaviour }

export let hangReached = Promise.withResolvers<void>()

export const watchdogChecks = () => Bun.sleep(limits.checkEveryMs * 3)

export function moveClock(ms: number) {
  setSystemTime(Date.now() + ms)
}

const connector = defineConnector({
  id: 'slow',
  name: 'Slow',
  version: '0.0.0',
  description: 'test',
  hosts: ['127.0.0.1'],
  configFields: [],
  async discover(ctx) {
    if (behaviour.hangInDiscover) await hangUntilStopped(ctx)
    const events: StreamSchema = {
      name: 'events',
      syncMode: 'incremental',
      primaryKey: ['id'],
      columns: { id: 'BIGINT' },
    }
    return behaviour.later ? [events, { ...events, name: 'later' }] : [events]
  },
  async *read(ctx, { stream, state }) {
    if (stream.name === 'later') {
      yield { type: 'records', records: [{ id: 1 }, { id: 2 }, { id: 3 }] }
      return
    }
    if (behaviour.requestUrl) {
      const { json } = await request<{ ids: number[] }>(ctx, behaviour.requestUrl)
      yield { type: 'records', records: json.ids.map((id) => ({ id })) }
      return
    }
    if (behaviour.rawFetchUrl) {
      await ctx.fetch(behaviour.rawFetchUrl)
      return
    }
    if (behaviour.declaredWaitMs > 0) ctx.waitingUntil?.(Date.now() + behaviour.declaredWaitMs)
    for (let page = (state as { page?: number } | undefined)?.page ?? 0; page < behaviour.pages; page++) {
      if (page === behaviour.hangAt) {
        hangReached.resolve()
        await hangUntilStopped(ctx)
      }
      if (behaviour.pageTakesMs > 0) {
        moveClock(behaviour.pageTakesMs)
        await watchdogChecks()
      }
      const records = behaviour.empty ? [] : Array.from({ length: 10 }, (_, i) => ({ id: page * 10 + i }))
      yield { type: 'records', records }
      yield { type: 'checkpoint', state: { page: page + 1 } }
    }
  },
})

export function stuckParentConnector(baseUrl: string) {
  const ids = { type: 'object' as const, properties: { id: { type: 'integer' as const } } }
  const parsed = parseConnectorSpec({
    id: 'stuck',
    name: 'Stuck',
    hosts: ['127.0.0.1'],
    baseUrl,
    streams: [
      { name: 'stuck', path: '/stuck', primaryKey: ['id'], schema: ids },
      {
        name: 'stuck_child',
        path: '/stuck/{{ partition.parent_id }}/children',
        partition: { type: 'parent', stream: 'stuck', values: { parent_id: 'id' } },
        primaryKey: ['id'],
        schema: ids,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('\n'))
  return connectorFromSpec(parsed.spec)
}

export class SessionsSeen extends InProcessLauncher {
  readonly sessions: { closed: boolean }[] = []

  override async open(target: LaunchTarget, start: SessionStart) {
    const session = await super.open(target, start)
    const seen = { closed: false }
    this.sessions.push(seen)
    return {
      ...session,
      close: async (reason?: string) => {
        seen.closed = true
        await session.close(reason)
      },
    }
  }
}

export let launcherOfTheLastOpen = new SessionsSeen([connector])

export async function open(options: { schedule?: boolean; stallAfterMs?: number; log?: Logger } = {}) {
  Object.assign(behaviour, defaultBehaviour)
  hangReached = Promise.withResolvers<void>()
  launcherOfTheLastOpen = new SessionsSeen([connector])
  const engine = await openTestEngine({
    connectors: [connector],
    launcher: launcherOfTheLastOpen,
    allowPrivateNetwork: true,
    limits: { ...limits, ...(options.stallAfterMs ? { stallAfterMs: options.stallAfterMs } : {}) },
    ...(options.log ? { log: options.log } : {}),
  })
  await workspaceOf(engine).saveSource({
    id: 'slow',
    name: 'Slow',
    connector: 'slow',
    config: {},
    ...(options.schedule ? { schedule: { everyMinutes: 60 } } : {}),
  })
  return engine
}

export function serveApi(handler: (request: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler })
  onCleanup(() => server.stop(true))
  return `http://127.0.0.1:${server.port}/items`
}

export const slowSource = {
  id: 'slow',
  name: 'Slow',
  connector: 'slow',
  config: {},
  connectorName: 'Slow',
  connectorOrigin: 'builtin' as const,
}

export const slowConnector = { connector: 'slow', version: '0.0.0' }

export const STALLED = `no progress for ${limits.stallAfterMs} ms`

export const source = async (engine: Engine) =>
  (await engine.sourceStatuses(owner)).find((s) => s.id === 'slow')!
export const rows = (engine: Engine, sql: string) => duckdbOf(engine).rows(sql)
export const stallStreak = (engine: Engine) =>
  metaOf(engine)
    .sourceRuntime.all()
    .find((runtime) => runtime.sourceId === 'slow')?.consecutiveStalls ?? 0
export const streamRecord = (engine: Engine, stream: string) =>
  streamRecordsOf(engine)
    .of()
    .find((record) => record.stream === stream)

export const forgetRuns = (engine: Engine) => metaOf(engine).syncRuns.deleteRuns('slow')
