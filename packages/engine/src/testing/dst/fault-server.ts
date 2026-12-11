import type { VirtualClock } from './clock.ts'
import type { OrderRecord, WorldOracle } from './oracle.ts'
import type { PRNG } from './prng.ts'

export interface HttpFaultConfig {
  httpErrorProb: number
  dropProb: number
  injectDuplicates: boolean
  shuffleOrder: boolean
  overlapWindow: boolean
  maxTransientFailures: number
  crashOnPage?: number
}

export const CLEAN_HTTP_FAULTS: HttpFaultConfig = {
  httpErrorProb: 0,
  dropProb: 0,
  injectDuplicates: false,
  shuffleOrder: false,
  overlapWindow: false,
  maxTransientFailures: 0,
}

export interface HttpFaultStats {
  requests: number
  injected429: number
  injected5xx: number
  injectedDrops: number
  injectedDuplicates: number
  injectedOutOfOrder: number
}

interface OrderPayload {
  id: number
  updated_at: string
  order_date: string
  amount: number
  status: OrderRecord['status']
  note: string | null
}

function toOrderPayload(order: OrderRecord): OrderPayload {
  return {
    id: order.id,
    updated_at: order.updated_at,
    order_date: order.order_date,
    amount: order.amount,
    status: order.status,
    note: order.note,
  }
}

function compareOrders(a: OrderRecord, b: OrderRecord, shuffle: boolean): number {
  if (shuffle) {
    const jitterA = (((a.id * 2654435761) >>> 0) % 48_000) - 24_000
    const jitterB = (((b.id * 2654435761) >>> 0) % 48_000) - 24_000
    return Date.parse(a.updated_at) + jitterA - (Date.parse(b.updated_at) + jitterB) || a.id - b.id
  }
  return Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id
}

export class ChaosHttpServer {
  private readonly server: ReturnType<typeof Bun.serve>
  faults: HttpFaultConfig = { ...CLEAN_HTTP_FAULTS }
  private transientInjected = 0
  readonly stats: HttpFaultStats = {
    requests: 0,
    injected429: 0,
    injected5xx: 0,
    injectedDrops: 0,
    injectedDuplicates: 0,
    injectedOutOfOrder: 0,
  }

  constructor(
    private readonly oracle: WorldOracle,
    private readonly rng: PRNG,
    private readonly clock?: VirtualClock,
  ) {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => this.handle(request),
    })
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.server.port}`
  }

  setFaults(config: HttpFaultConfig) {
    this.faults = { ...config }
    this.transientInjected = 0
  }

  async close() {
    await this.server.stop(true)
  }

  private handle(request: Request): Response {
    this.stats.requests++
    const url = new URL(request.url)
    const page = Number(url.searchParams.get('page') ?? '1')
    const size = Number(url.searchParams.get('per_page') ?? '4')
    const since = url.searchParams.get('since')
    const archived = url.searchParams.get('archived') === 'true'

    const faultResponse = this.maybeFaultResponse(page)
    if (faultResponse) return faultResponse
    if (url.pathname === '/orders') return this.serveOrders(page, size, since, archived)
    if (url.pathname === '/events') return this.serveEvents(page, size, since)
    return new Response('not found', { status: 404 })
  }

  private maybeFaultResponse(page: number): Response | null {
    if (this.faults.crashOnPage !== undefined && page === this.faults.crashOnPage) {
      this.stats.injectedDrops++
      return new Response('{"truncated": [1, 2', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const transient = this.maybeTransientError()
    if (transient) return transient
    return this.maybeDropResponse()
  }

  private maybeTransientError(): Response | null {
    if (
      this.faults.httpErrorProb <= 0 ||
      this.transientInjected >= this.faults.maxTransientFailures ||
      !this.rng.bool(this.faults.httpErrorProb)
    ) {
      return null
    }
    this.transientInjected++
    const kind = this.rng.pick(['429_sec', '429_none', '429_date', '429_huge', '500', '502', '503'] as const)
    if (kind.startsWith('429')) {
      this.stats.injected429++
      const headers: Record<string, string> = {}
      if (kind === '429_sec') {
        headers['Retry-After'] = '0.01'
      } else if (kind === '429_date') {
        const nowMs = this.clock ? this.clock.now().getTime() : Date.now()
        headers['Retry-After'] = new Date(nowMs + 20).toUTCString()
      } else if (kind === '429_huge') {
        headers['Retry-After'] = '99999'
      }
      return new Response('rate limited', { status: 429, headers })
    }
    this.stats.injected5xx++
    const status = Number(kind)
    return new Response(`upstream error ${status}`, { status })
  }

  private maybeDropResponse(): Response | null {
    if (this.faults.dropProb <= 0 || !this.rng.bool(this.faults.dropProb)) return null
    this.stats.injectedDrops++
    const mode = this.rng.pick(['truncated_json', 'stream_error'] as const)
    if (mode === 'truncated_json') {
      return new Response('[{"id": 1, "broken": ', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('[{"id":1}'))
        controller.error(Object.assign(new Error('Connection reset by peer'), { code: 'ECONNRESET' }))
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } })
  }

  private serveOrders(page: number, size: number, since: string | null, archived: boolean): Response {
    if (archived) {
      const deleted = [...this.oracle.orders.values()]
        .filter((o) => o.deleted)
        .sort((a, b) => a.id - b.id)
        .map(toOrderPayload)
      return Response.json(deleted.slice((page - 1) * size, page * size))
    }

    const sinceMs = since ? Date.parse(since) : -Infinity
    const overlapOffsetMs = this.faults.overlapWindow ? 120_000 : 0
    const matching = [...this.oracle.orders.values()]
      .filter((o) => !o.deleted && Date.parse(o.updated_at) >= sinceMs - overlapOffsetMs)
      .sort((a, b) => compareOrders(a, b, this.faults.shuffleOrder))

    if (this.faults.shuffleOrder && page === 1 && matching.length > 1) {
      this.stats.injectedOutOfOrder++
    }

    const slice = matching.slice((page - 1) * size, page * size).map(toOrderPayload)
    return Response.json(this.withOrderDuplicates(slice, matching, page, size))
  }

  private withOrderDuplicates(
    slice: OrderPayload[],
    matching: OrderRecord[],
    page: number,
    size: number,
  ): OrderPayload[] {
    const first = slice[0]
    if (!this.faults.injectDuplicates || !first) return slice
    this.stats.injectedDuplicates++
    const staleCopy: OrderPayload = { ...first, amount: first.amount + 777, note: 'dup-before-real' }
    const result: OrderPayload[] = [staleCopy, ...slice, { ...first }]
    const prev = page > 1 ? matching[(page - 2) * size] : undefined
    if (prev) result.push(toOrderPayload(prev))
    return result
  }

  private serveEvents(page: number, size: number, since: string | null): Response {
    const sinceMs = since ? Date.parse(since) : -Infinity
    const matching = [...this.oracle.driftEvents.values()]
      .filter((e) => Date.parse(e.updated_at) >= sinceMs)
      .sort((a, b) => {
        if (this.faults.shuffleOrder) {
          const hA = ((a.id * 2246822519) >>> 0) % 10000
          const hB = ((b.id * 2246822519) >>> 0) % 10000
          return hA - hB || a.id - b.id
        }
        return Date.parse(a.updated_at) - Date.parse(b.updated_at) || a.id - b.id
      })

    const slice = matching.slice((page - 1) * size, page * size).map((e) => ({
      id: e.id,
      updated_at: e.updated_at,
      ...e.extras,
    }))
    const first = slice[0]
    if (this.faults.injectDuplicates && first) return Response.json([...slice, { ...first }])
    return Response.json(slice)
  }
}

export function httpConnectorSpec(baseUrl: string) {
  return {
    id: 'chaos_http',
    name: 'Chaos HTTP API',
    hosts: ['127.0.0.1'],
    baseUrl,
    config: [],
    streams: [
      {
        name: 'orders',
        path: '/orders',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            updated_at: { type: 'string', format: 'date-time' },
            order_date: { type: 'string', format: 'date' },
            amount: { type: 'integer' },
            status: { type: 'string' },
            note: { type: 'string' },
          },
        },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 4 },
        incremental: {
          cursorField: 'updated_at',
          param: 'since',
          order: 'asc',
          lookbackSeconds: 60,
        },
        tombstones: {
          params: { archived: 'true' },
        },
      },
      {
        name: 'events',
        path: '/events',
        primaryKey: ['id'],
        schemaDrift: 'evolve',
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        pagination: { type: 'page', param: 'page', sizeParam: 'per_page', size: 4 },
        incremental: {
          cursorField: 'updated_at',
          param: 'since',
          lookbackSeconds: 0,
        },
      },
    ],
  }
}
