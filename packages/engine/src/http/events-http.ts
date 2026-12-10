import type { Accounts } from '../auth/accounts.ts'
import type { Authenticator, Principal, SessionUse } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import { EventsBroadcastHub, type EventsSubscriber } from './events-hub.ts'

export { EventsBroadcastHub }

export interface EventsStreamInput {
  engine: Engine
  principal: Principal
  request: Request
  server: Pick<Bun.Server<unknown>, 'timeout'>
  authenticator: Authenticator
  credential: Request
  accounts: Accounts | undefined
  cors: Record<string, string>
  pingEveryMs: number
  hub?: EventsBroadcastHub
  principalIfAny: (
    authenticator: Authenticator,
    request: Request,
    use: SessionUse,
  ) => Promise<Principal | null>
}

export function createEventsResponse({
  engine,
  principal,
  request,
  server,
  authenticator,
  credential,
  accounts,
  cors,
  pingEveryMs,
  hub,
  principalIfAny,
}: EventsStreamInput) {
  server.timeout(request, 0)
  const activeHub = hub ?? new EventsBroadcastHub(engine, accounts, pingEveryMs)
  let removeSubscriber = () => {}
  let closed = false

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      function end() {
        if (closed) return
        closed = true
        request.signal.removeEventListener('abort', end)
        removeSubscriber()
        try {
          controller.close()
        } catch {}
      }
      request.signal.addEventListener('abort', end, { once: true })
      const subscriber: EventsSubscriber = {
        enqueue(chunk) {
          if (closed) return
          try {
            controller.enqueue(chunk)
          } catch {
            end()
          }
        },
        async recheck() {
          if (closed) return false
          let still: Principal | null
          try {
            still = await principalIfAny(authenticator, credential, 'recheck')
          } catch {
            return true
          }
          if (!still) {
            end()
            return false
          }
          return true
        },
        close: end,
      }
      removeSubscriber = activeHub.add(principal, subscriber)
    },
    cancel() {
      if (closed) return
      closed = true
      removeSubscriber()
    },
  })
  return new Response(stream, {
    headers: { ...cors, 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
  })
}
