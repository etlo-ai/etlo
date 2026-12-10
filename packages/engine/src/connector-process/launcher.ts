import type { CallContext, PlannedRequest, ReadRequest, SessionCalls } from '@etlo/connector-sdk'
import type { PageChannel } from '../connector-side/page-channel.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'

export interface ConnectorSession extends SessionCalls {
  plannedRequests(): Promise<PlannedRequest[]>
  peakMemory(): number | null
  takesCalls(): boolean
  close(reason?: string): Promise<void>
}

export interface SessionPage extends PageChannel {
  readStream(stream: string | null): Promise<void>
  close(): Promise<void>
}

export function readingStreams(session: ConnectorSession, page: SessionPage, checked: string | null) {
  const reading = async <T>(stream: string | null, call: () => Promise<T>) => {
    await page.readStream(stream)
    try {
      return await call()
    } finally {
      await page.readStream(null).catch(() => {})
    }
  }
  async function* read(ctx: CallContext, request: ReadRequest) {
    await page.readStream(request.stream.name)
    try {
      yield* session.read(ctx, request)
    } finally {
      await page.readStream(null).catch(() => {})
    }
  }
  const aware: ConnectorSession = {
    check: (ctx) => reading(checked, () => session.check(ctx)),
    test: (ctx) => session.test(ctx),
    discover: (ctx, request) => session.discover(ctx, request),
    read,
    readSource: (ctx, request) => session.readSource(ctx, request),
    options: (ctx, request) => session.options(ctx, request),
    account: (ctx) => session.account(ctx),
    tables: (ctx) => session.tables(ctx),
    readiness: (ctx, request) => session.readiness(ctx, request),
    cleanUp: (ctx, request) => session.cleanUp(ctx, request),
    plannedRequests: () => session.plannedRequests(),
    peakMemory: () => session.peakMemory(),
    takesCalls: () => session.takesCalls(),
    close: (reason) => session.close(reason),
  }
  return aware
}

export interface ConnectorLauncher {
  open(target: LaunchTarget, start: SessionStart, page?: SessionPage): Promise<ConnectorSession>
  close(): Promise<void>
}
