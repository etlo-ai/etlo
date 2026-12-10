import {
  errorMessage,
  type Account,
  type BrowserPage,
  type Connector,
  type ConnectorContext,
  type DatabaseTable,
  type DiscoverRequest,
  type Dial,
  type OptionList,
  type OptionsRequest,
  type PartitionReport,
  type ReadMessage,
  type LeftInSource,
  type ReadinessRequest,
  type ReadRequest,
  type RequestLimits,
  type SourceReadMessage,
  type SourceReadRequest,
  type StreamSchema,
  type TraceEvent,
} from './connector.ts'
import type { SourceReadiness } from './connection-test.ts'
import type { ConnectionTest } from './connection-test.ts'

interface TestLimits {
  partitions: number
  requestsPerPartition: number
}

export interface SessionLimits {
  requestLimits?: RequestLimits
  test?: TestLimits
}

export interface CallHooks extends Pick<
  ConnectorContext,
  | 'log'
  | 'debug'
  | 'trace'
  | 'waitingUntil'
  | 'credentialObtained'
  | 'secretReplaced'
  | 'inspect'
  | 'ruleMatched'
> {
  partitionsRead?: (stream: string, info: PartitionReport) => void
  requestBudgetSpent?: () => void
}

export interface CallContext extends CallHooks {
  secrets: Record<string, string>
  signal: AbortSignal
}

export interface SessionCalls {
  check(ctx: CallContext): Promise<void>
  test(ctx: CallContext): Promise<ConnectionTest>
  discover(ctx: CallContext, request: DiscoverRequest): Promise<StreamSchema[]>
  read(ctx: CallContext, request: ReadRequest): AsyncIterable<ReadMessage>
  readSource(ctx: CallContext, request: SourceReadRequest): AsyncIterable<SourceReadMessage>
  options(ctx: CallContext, request: OptionsRequest): Promise<OptionList>
  account(ctx: CallContext): Promise<Account>
  tables(ctx: CallContext): Promise<DatabaseTable[]>
  readiness(ctx: CallContext, request: ReadinessRequest): Promise<SourceReadiness>
  cleanUp(ctx: CallContext, request: ReadinessRequest): Promise<LeftInSource[]>
}

export interface SessionContextOptions {
  config: Record<string, unknown>
  secrets: Record<string, string>
  limits: SessionLimits
  fetch: (signal: AbortSignal) => typeof fetch
  dial: (signal: AbortSignal) => Dial
  page?: (signal: AbortSignal) => BrowserPage
}

interface Budget {
  stream: string | null
  requests: number
  partitions: number
  spent: AbortController
}

interface LiveContext {
  ctx: ConnectorContext
  budget: Budget
}

interface CallState {
  budget: Budget
  signal: AbortSignal
  fetch: typeof fetch
  dial: Dial
  page?: BrowserPage
}

class SessionContexts {
  private readonly contexts = new WeakMap<CallHooks, LiveContext>()

  constructor(private readonly options: SessionContextOptions) {}

  forCall(hooks: CallHooks, signal: AbortSignal, reading: string | null = null) {
    const spent = new AbortController()
    const budget: Budget = { stream: reading, requests: 0, partitions: 0, spent }
    const callSignal = this.options.limits.test ? AbortSignal.any([signal, spent.signal]) : signal
    const recorded = this.recorded(this.options.fetch(callSignal), hooks)
    const call: CallState = {
      budget,
      signal: callSignal,
      fetch: this.budgeted(budget, hooks, recorded),
      dial: this.options.dial(callSignal),
    }
    const page = this.options.page?.(callSignal)
    if (page) call.page = hooks.trace ? recordingPage(page, hooks.trace) : page
    const known = this.contexts.get(hooks)
    if (!known) return this.created(hooks, call)
    known.budget = budget
    known.ctx.signal = call.signal
    known.ctx.fetch = call.fetch
    known.ctx.dial = call.dial
    if (call.page) known.ctx.page = call.page
    return known.ctx
  }

  private created(hooks: CallHooks, call: CallState) {
    const { config, secrets, limits } = this.options
    const ctx: ConnectorContext = {
      config,
      secrets,
      fetch: call.fetch,
      dial: call.dial,
      signal: call.signal,
      log: (message) => hooks.log(message),
      debug: (message) => hooks.debug(message),
    }
    const live: LiveContext = { ctx, budget: call.budget }
    if (call.page) ctx.page = call.page
    if (hooks.trace) ctx.trace = hooks.trace
    if (hooks.waitingUntil) ctx.waitingUntil = hooks.waitingUntil
    if (hooks.inspect) ctx.inspect = hooks.inspect
    if (hooks.ruleMatched) ctx.ruleMatched = hooks.ruleMatched
    if (limits.requestLimits) ctx.requestLimits = limits.requestLimits
    ctx.credentialObtained = (value) => {
      if (keepCredential(secrets, value)) hooks.credentialObtained?.(value)
    }
    const replace = hooks.secretReplaced
    if (replace) {
      ctx.secretReplaced = async (key, value) => {
        await replace(key, value)
        const old = secrets[key]
        if (old) keepCredential(secrets, old)
        secrets[key] = value
      }
    }
    if (limits.test) {
      ctx.partitions = {
        limit: limits.test.partitions,
        report: (stream, info) => {
          if (stream === live.budget.stream) live.budget.partitions = info.read.length
          hooks.partitionsRead?.(stream, info)
        },
      }
    }
    this.contexts.set(hooks, live)
    return ctx
  }

  private recorded(inner: typeof fetch, hooks: CallHooks) {
    if (!hooks.trace) return inner
    return recordingFetch(inner, hooks.trace)
  }

  private budgeted(budget: Budget, hooks: CallHooks, inner: typeof fetch) {
    const test = this.options.limits.test
    if (!test || budget.stream === null) return inner
    return ((input: Request | string | URL, init?: RequestInit) => {
      const allowed = test.requestsPerPartition * Math.max(1, budget.partitions)
      budget.requests++
      if (budget.requests > allowed) {
        hooks.requestBudgetSpent?.()
        budget.spent.abort(new Error('the test read its budget of requests'))
        return Promise.reject(budget.spent.signal.reason)
      }
      return inner(input, init)
    }) as typeof fetch
  }
}

const KEPT_CREDENTIAL = 'obtained:'

export function keepCredential(secrets: Record<string, string>, value: string) {
  if (Object.values(secrets).includes(value)) return false
  const kept = Object.keys(secrets).filter((key) => key.startsWith(KEPT_CREDENTIAL)).length
  secrets[`${KEPT_CREDENTIAL}${kept + 1}`] = value
  return true
}

export function localSession(connector: Connector, options: SessionContextOptions): SessionCalls {
  const contexts = new SessionContexts(options)
  return {
    check: async (ctx) => {
      await connector.check?.(contexts.forCall(ctx, ctx.signal))
    },
    test: async (ctx) => {
      if (!connector.test) throw new Error(`${connector.name} has no connection test in stages`)
      return connector.test(contexts.forCall(ctx, ctx.signal))
    },
    discover: (ctx, request) => connector.discover(contexts.forCall(ctx, ctx.signal), request),
    read: (ctx, request) => connector.read(contexts.forCall(ctx, ctx.signal, request.stream.name), request),
    readSource: (ctx, request) => {
      if (!connector.sourceRead) return noSourceRead(connector)
      return connector.sourceRead.read(contexts.forCall(ctx, ctx.signal), request)
    },
    options: async (ctx, request) => {
      if (!connector.options) throw new Error(`${connector.name} offers no options for its settings`)
      return connector.options(contexts.forCall(ctx, ctx.signal), request)
    },
    account: async (ctx) => {
      if (!connector.account) throw new Error(`${connector.name} declares no account`)
      return connector.account(contexts.forCall(ctx, ctx.signal))
    },
    tables: async (ctx) => {
      if (!connector.tables) throw new Error(`${connector.name} lists no tables to pick from`)
      return connector.tables(contexts.forCall(ctx, ctx.signal))
    },
    readiness: async (ctx, request) => {
      if (!connector.sourceRead) throw new Error(`${connector.name} declares no read for the whole source`)
      return connector.sourceRead.ready(contexts.forCall(ctx, ctx.signal), request)
    },
    cleanUp: async (ctx, request) => {
      if (!connector.sourceRead) throw new Error(`${connector.name} declares no read for the whole source`)
      return connector.sourceRead.cleanUp(contexts.forCall(ctx, ctx.signal), request)
    },
  }
}

// oxlint-disable-next-line require-yield -- it only throws, as a read the connector doesn't offer
async function* noSourceRead(connector: Connector): AsyncGenerator<SourceReadMessage> {
  throw new Error(`${connector.name} declares no read for the whole source`)
}

export class CommittedStates implements AsyncIterable<unknown> {
  private readonly states: unknown[] = []
  private ended = false
  private wake: (() => void) | null = null

  committed(state: unknown) {
    if (this.ended) return
    this.states.push(state)
    this.woken()
  }

  end() {
    this.ended = true
    this.woken()
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.states.length > 0) yield this.states.shift()
      else if (this.ended) return
      else await new Promise<void>((resolve) => (this.wake = resolve))
    }
  }

  private woken() {
    const wake = this.wake
    this.wake = null
    wake?.()
  }
}

function recordingPage(page: BrowserPage, trace: (event: TraceEvent) => void): BrowserPage {
  return {
    async navigate(url) {
      const startedMs = performance.now()
      const elapsed = () => Math.round(performance.now() - startedMs)
      try {
        const visit = await page.navigate(url)
        trace({ type: 'page', url: visit.url, status: visit.status, ms: elapsed() })
        return visit
      } catch (error) {
        trace({ type: 'page', url, status: null, ms: elapsed(), error: errorMessage(error) })
        throw error
      }
    },
    extract: (extraction) => page.extract(extraction),
  }
}

export function recordingFetch(inner: typeof fetch, trace: (event: TraceEvent) => void): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input)
    const given = init?.method ?? (input instanceof Request ? input.method : 'GET')
    const method = given.toUpperCase()
    const sentMs = performance.now()
    const elapsed = () => Math.round(performance.now() - sentMs)
    let response: Response
    try {
      response = await inner(input, init)
    } catch (error) {
      trace({ type: 'request', method, url, status: null, ms: elapsed(), error: errorMessage(error) })
      throw error
    }
    trace({ type: 'request', method, url, status: response.status, ms: elapsed() })
    return response
  }) as typeof fetch
}
