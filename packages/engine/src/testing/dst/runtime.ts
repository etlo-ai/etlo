import { UTC } from '@etlo/calendar'
import type { Connector, SessionCalls } from '@etlo/connector-sdk'
import type { Principal } from '../../auth/principal.ts'
import type { ConnectorLauncher, ConnectorSession, SessionPage } from '../../connector-process/launcher.ts'
import { sessionFromStart } from '../../connector-side/session-from-start.ts'
import type { LaunchTarget, SessionStart } from '../../connector-side/session-start.ts'
import { Engine } from '../../engine.ts'
import type { FailpointHook } from '../../shared/failpoints.ts'
import { loggerFor } from '../../shared/log.ts'
import { DEFAULT_MAX_SYNCS } from '../../sync/limits.ts'
import { SyncLine } from '../../sync/sync-line.ts'
import { FS_IN_THIS_THREAD } from '../fs-in-this-thread.ts'
import { memorySecrets } from '../memory-secrets.ts'
import type { VirtualClock } from './clock.ts'

export const DST_OWNER: Principal = { subject: { id: 'dst-owner', name: 'DST Owner' }, role: 'owner' }
const DST_WAREHOUSE_KEY = 'dGVzdC13YXJlaG91c2Uta2V5LW5vdC1hLXNlY3JldC0wMQ=='
const SILENT_LOG = loggerFor(() => {})

const FAST_REQUEST_LIMITS: NonNullable<SessionStart['limits']['requestLimits']> = {
  retries: 2,
  timeoutMs: 2_000,
  maxRetryAfterMs: 120,
  backoffMs: 5,
  run: 'a sync',
}

function endedByClose<T extends SessionCalls>(session: T) {
  const { promise: ended, reject } = Promise.withResolvers<never>()
  ended.catch(() => {})
  const until = <R>(call: Promise<R>) => Promise.race([call, ended])
  async function* untilEnded<M>(read: AsyncIterable<M>) {
    const messages = read[Symbol.asyncIterator]()
    while (true) {
      const next = await until(messages.next())
      if (next.done) return
      yield next.value
    }
  }
  const calls: T = {
    ...session,
    check: (ctx) => until(session.check(ctx)),
    test: (ctx) => until(session.test(ctx)),
    discover: (ctx, request) => until(session.discover(ctx, request)),
    read: (ctx, request) => untilEnded(session.read(ctx, request)),
    readSource: (ctx, request) => untilEnded(session.readSource(ctx, request)),
    options: (ctx, request) => until(session.options(ctx, request)),
    account: (ctx) => until(session.account(ctx)),
    tables: (ctx) => until(session.tables(ctx)),
  }
  const end = (reason: string) => reject(Object.assign(new Error(reason), { name: 'AbortError' }))
  return { calls, end }
}

class FastDstLauncher implements ConnectorLauncher {
  constructor(private readonly builtins: Connector[]) {}

  async open(target: LaunchTarget, start: SessionStart, page?: SessionPage): Promise<ConnectorSession> {
    const fastStart: SessionStart = {
      ...start,
      limits: { ...start.limits, requestLimits: FAST_REQUEST_LIMITS },
    }
    const { calls, end } = endedByClose(await sessionFromStart(target, fastStart, this.builtins, page))
    let closed = false
    return {
      ...calls,
      peakMemory: () => null,
      takesCalls: () => !closed,
      close: async (reason = 'The session closed') => {
        closed = true
        end(reason)
        await page?.close()
      },
    }
  }

  async close() {}
}

export interface OpenDstEngineOptions {
  root: string
  builtins: Connector[]
  clock: VirtualClock
  failpoints?: FailpointHook
}

export async function openDstEngine(options: OpenDstEngineOptions): Promise<Engine> {
  const engine = await Engine.open({
    root: options.root,
    connectors: options.builtins,
    launcher: new FastDstLauncher(options.builtins),
    secrets: memorySecrets(),
    machineTimezone: () => UTC,
    historyFs: FS_IN_THIS_THREAD,
    syncLineOfTheProcess: new SyncLine(DEFAULT_MAX_SYNCS),
    inMemory: false,
    duckdb: { encryptionKey: DST_WAREHOUSE_KEY, checkExtensionSignatures: false },
    allowPrivateNetwork: true,
    clock: options.clock.now,
    failpoints: options.failpoints,
    log: SILENT_LOG,
    limits: {
      catchUpEveryMs: 50,
      progressEveryMs: 50,
    },
  })
  await engine.catchUp()
  return engine
}
