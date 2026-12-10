import {
  errorMessage,
  type Account,
  type CallContext,
  type ConnectionTest,
  type DatabaseTable,
  type DiscoverRequest,
  type LeftInSource,
  type OptionList,
  type OptionsRequest,
  type PlannedRequest,
  type ReadMessage,
  type ReadinessRequest,
  type ReadRequest,
  type SourceReadiness,
  type SourceReadMessage,
  type SourceReadRequest,
  type StreamSchema,
} from '@etlo/connector-sdk'
import type { FromPool, ToPool } from '../connector-side/pooled-connector-process.ts'
import {
  errorFromWire,
  HOOK_NAMES,
  wireError,
  type BatchMessage,
  type CallRequest,
  type ContextRef,
  type FromConnector,
  type HookFired,
  type ToConnector,
} from '../connector-side/protocol.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { BinaryFrameChannel } from './binary-pipe.ts'
import { CallInbox } from './call-inbox.ts'
import type { ConnectorPids } from './connector-pids.ts'
import type { ConnectorSession, SessionPage } from './launcher.ts'
import type { ConnectorLimits } from './limits.ts'
import type { MemoryReader } from './process-memory.ts'
import {
  abortError,
  asError,
  channelKeptRunningError,
  crashedWith,
  isChannelClosed,
  memoryExceededError,
  settlesWithin,
  TRUSTING_THE_SYSTEMS_AUTHORITIES,
  unexpectedExit,
} from './session-errors.ts'

const MAX_SESSIONS_PER_HOST = 8
const IDLE_SHUTDOWN_MS = 30_000
const POOLABLE_BUILTINS = new Set(['postgres', 'csv'])

export function isPoolableDeclarative(target: LaunchTarget, page: SessionPage | undefined): boolean {
  if (page !== undefined) return false
  if (target.kind === 'builtin') return POOLABLE_BUILTINS.has(target.id)
  if (target.spec.transport === 'browser') return false
  if (Object.keys(target.scripts).length > 0) return false
  return !target.spec.streams.some((stream) => stream.file !== undefined)
}

interface PendingCall {
  call: number
  inbox: CallInbox
}

class PooledSession implements ConnectorSession {
  private readonly starting = Promise.withResolvers<void>()
  private readonly closedAck = Promise.withResolvers<void>()
  private readonly calls = new Map<number, CallInbox>()
  private readonly contextNumbers = new Map<CallContext, number>()
  private readonly contexts = new Map<number, CallContext>()
  private readonly liveCalls = new Map<number, PendingCall>()
  private readonly saving = new Set<Promise<void>>()
  private nextCall = 0
  private nextContext = 0
  private ended: Error | null = null
  private closing: Promise<void> | null = null

  constructor(
    readonly id: number,
    private readonly host: PooledConnectorHost,
    private readonly start: SessionStart,
    private readonly graceMs: number,
  ) {
    this.starting.promise.catch(() => {})
    this.closedAck.promise.catch(() => {})
  }

  peakMemory() {
    return this.host.peakMemory()
  }

  takesCalls() {
    return this.ended === null && this.host.alive
  }

  async launch(target: LaunchTarget) {
    await this.host.waitUntilReady()
    this.send({ type: 'start', target, start: this.start, binaryPipe: this.host.binaryPipe !== null })
    await this.starting.promise
  }

  async check(ctx: CallContext) {
    await this.answer(ctx, { method: 'check' })
  }

  async test(ctx: CallContext) {
    return (await this.answer(ctx, { method: 'test' })) as ConnectionTest
  }

  async discover(ctx: CallContext, request: DiscoverRequest) {
    return (await this.answer(ctx, { method: 'discover', request })) as StreamSchema[]
  }

  async options(ctx: CallContext, request: OptionsRequest) {
    return (await this.answer(ctx, { method: 'options', request })) as OptionList
  }

  async account(ctx: CallContext) {
    return (await this.answer(ctx, { method: 'account' })) as Account
  }

  async tables(ctx: CallContext) {
    return (await this.answer(ctx, { method: 'tables' })) as DatabaseTable[]
  }

  async readiness(ctx: CallContext, request: ReadinessRequest) {
    return (await this.answer(ctx, { method: 'readiness', request })) as SourceReadiness
  }

  async cleanUp(ctx: CallContext, request: ReadinessRequest) {
    return (await this.answer(ctx, { method: 'cleanUp', request })) as LeftInSource[]
  }

  async plannedRequests() {
    const { call, inbox } = this.registered()
    if (!inbox.settled) this.send({ type: 'plannedRequests', call })
    try {
      return (await inbox.result()) as PlannedRequest[]
    } finally {
      this.calls.delete(call)
    }
  }

  async *read(ctx: CallContext, request: ReadRequest) {
    yield* this.batches<ReadMessage>(ctx, this.begin(ctx, { method: 'read', request }))
  }

  async *readSource(ctx: CallContext, { committed, ...request }: SourceReadRequest) {
    const reading = this.begin(ctx, { method: 'readSource', request })
    void this.passCommitsOn(reading, committed)
    yield* this.batches<SourceReadMessage>(ctx, reading)
  }

  close(reason = 'The session closed') {
    this.closing ??= this.closeOnce(reason)
    return this.closing
  }

  private async closeOnce(reason: string) {
    const stop = abortError(reason)
    if (this.ended === null && this.host.alive) {
      this.send({ type: 'stop', reason: wireError(stop) })
      this.ended = stop
      void this.failCalls(stop)
      const stopped = await settlesWithin(this.closedAck.promise, this.graceMs)
      if (!stopped) this.host.kill(stop)
    } else {
      this.ended ??= stop
      void this.failCalls(this.ended)
    }
    await Promise.all(this.saving)
    this.host.releaseSession(this.id)
  }

  markClosed() {
    this.closedAck.resolve()
  }

  async failFromHost(reason: Error) {
    this.ended ??= reason
    this.starting.reject(reason)
    this.closedAck.resolve()
    await this.failCalls(reason)
  }

  receive(message: FromConnector) {
    switch (message.type) {
      case 'ready':
        return
      case 'started':
        if (message.error) this.starting.reject(errorFromWire(message.error, this.start.secrets))
        else this.starting.resolve()
        return
      case 'hook':
        this.hear(message)
        return
      case 'secretReplaced':
        this.save(message.context, message.question, message.key, message.value)
        return
      case 'page':
        this.send({
          type: 'answer',
          question: message.question,
          error: 'This connector has no page: only a browser connector opens one',
        })
        return
      case 'batch':
        this.calls.get(message.call)?.push(message.message)
        return
      case 'batchJson':
        this.calls.get(message.call)?.pushRecordsJson(message.json)
        return
      case 'batchBin':
        this.receiveBinaryPending(message.call, message.seq)
        return
      case 'batchColumns':
        this.calls.get(message.call)?.pushBinaryFrame(message.frame)
        return
      case 'done':
        this.calls.get(message.call)?.settle({ result: message.result })
        return
      case 'failed':
        this.calls.get(message.call)?.settle({ error: errorFromWire(message.error, this.start.secrets) })
        return
      case 'crashed':
        this.ended ??= crashedWith(errorFromWire(message.error, this.start.secrets))
        return
    }
  }

  private receiveBinaryPending(call: number, seq: number) {
    const inbox = this.calls.get(call)
    if (inbox) inbox.pushBinaryPending(seq)
    else this.host.binaryPipe?.discard(seq)
  }

  private async passCommitsOn({ call, inbox }: PendingCall, committed: AsyncIterable<unknown>) {
    for await (const state of committed) {
      if (inbox.settled) return
      this.send({ type: 'committed', call, state })
    }
  }

  private async *batches<M extends BatchMessage>(ctx: CallContext, { call, inbox }: PendingCall) {
    try {
      for (;;) {
        const message = await inbox.next()
        if (message === null) return
        yield message as M
        this.send({ type: 'ack', call })
      }
    } finally {
      inbox.discardPendingBinary()
      this.abort(call, inbox, abortError('The engine stopped reading'))
      await inbox.finished()
      this.finish(ctx, call)
    }
  }

  private async answer(ctx: CallContext, request: CallRequest) {
    const { call, inbox } = this.begin(ctx, request)
    try {
      return await inbox.result()
    } finally {
      this.finish(ctx, call)
    }
  }

  private registered(): PendingCall {
    const call = ++this.nextCall
    const inbox = new CallInbox(this.host.binaryPipe)
    this.calls.set(call, inbox)
    if (this.ended) inbox.settle({ error: this.ended })
    return { call, inbox }
  }

  private begin(ctx: CallContext, request: CallRequest) {
    const pending = this.registered()
    if (pending.inbox.settled) return pending
    const context = this.refOf(ctx)
    this.liveCalls.set(context.number, pending)
    this.send({ type: 'call', call: pending.call, context, ...request })
    this.passAbortOn(pending.call, ctx.signal, pending.inbox)
    return pending
  }

  private finish(ctx: CallContext, call: number) {
    this.calls.get(call)?.discardPendingBinary()
    this.calls.delete(call)
    const number = this.contextNumbers.get(ctx)
    if (number !== undefined && this.liveCalls.get(number)?.call === call) this.liveCalls.delete(number)
  }

  private passAbortOn(call: number, signal: AbortSignal, inbox: CallInbox) {
    const abort = () => this.abort(call, inbox, asError(signal.reason))
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true, signal: inbox.over.signal })
  }

  private abort(call: number, inbox: CallInbox, reason: Error) {
    if (inbox.settled) return
    this.send({ type: 'abort', call, reason: wireError(reason) })
    const kill = setTimeout(() => this.host.kill(reason), this.graceMs)
    inbox.over.signal.addEventListener('abort', () => clearTimeout(kill), { once: true })
  }

  private async failCalls(reason: Error) {
    await Promise.all(this.saving)
    for (const inbox of this.calls.values()) inbox.settle({ error: reason })
  }

  private refOf(ctx: CallContext): ContextRef {
    const known = this.contextNumbers.get(ctx)
    if (known !== undefined) return { number: known }
    const number = ++this.nextContext
    this.contextNumbers.set(ctx, number)
    this.contexts.set(number, ctx)
    const hooks = HOOK_NAMES.filter((name) => typeof ctx[name] === 'function')
    return { number, hooks }
  }

  private hear(message: HookFired) {
    const live = this.liveCalls.get(message.context)
    if (live && message.hook === 'waitingUntil') live.inbox.whenTaken(() => this.fire(message))
    else this.fire(message)
  }

  private fire(message: HookFired) {
    const ctx = this.contexts.get(message.context)
    const hook = ctx?.[message.hook] as ((...args: unknown[]) => void) | undefined
    try {
      hook?.(...message.args)
    } catch (error) {
      const live = this.liveCalls.get(message.context)
      if (!live) return
      live.inbox.settle({ error: asError(error) })
      this.send({ type: 'abort', call: live.call, reason: wireError(error) })
    }
  }

  private save(context: number, question: number, key: string, value: string) {
    const saved = this.replace(context, question, key, value)
    this.saving.add(saved)
    void saved.finally(() => this.saving.delete(saved))
  }

  private async replace(context: number, question: number, key: string, value: string) {
    const replaced = this.contexts.get(context)?.secretReplaced
    try {
      if (!replaced) throw new Error(`"${key}" can't be replaced: nothing saves secrets in this run`)
      await replaced(key, value)
      this.send({ type: 'answer', question })
    } catch (error) {
      this.send({ type: 'answer', question, error: errorMessage(error) })
    }
  }

  private send(message: ToConnector) {
    this.host.sendToSession(this.id, message)
  }
}

interface HostOptions {
  command: string[]
  limits: ConnectorLimits
  memory: MemoryReader | null
  idleTimeoutMs: number
}

class PooledConnectorHost {
  private readonly child: Bun.Subprocess<'ignore', 'ignore', 'ignore'>
  readonly binaryPipe: BinaryFrameChannel | null
  private readonly ready = Promise.withResolvers<void>()
  private readonly sessions = new Map<number, PooledSession>()
  private readonly memoryWatch: Timer | null
  private idleTimer: Timer | null = null
  private nextSession = 0
  private running = true
  private draining = false
  private ended: Error | null = null
  private peakBytes: number | null = null
  private readonly limits: ConnectorLimits
  private readonly memory: MemoryReader | null
  private readonly idleTimeoutMs: number

  constructor({ command, limits, memory, idleTimeoutMs }: HostOptions) {
    this.limits = limits
    this.memory = memory
    this.idleTimeoutMs = idleTimeoutMs
    const usePipe = process.platform !== 'win32'
    this.child = Bun.spawn(command, {
      env: { ...process.env, ...TRUSTING_THE_SYSTEMS_AUTHORITIES },
      serialization: 'advanced',
      ipc: (message: FromPool) => this.receive(message),
      stdio: usePipe ? ['ignore', 'ignore', 'ignore', 'pipe'] : ['ignore', 'ignore', 'ignore'],
      onExit: (_child, code, signal) => void this.exitedWith(code, signal),
      onDisconnect: () => this.channelClosed(),
    }) as Bun.Subprocess<'ignore', 'ignore', 'ignore'>
    const pipeFd = usePipe ? (this.child.stdio as unknown[])[3] : null
    this.binaryPipe =
      typeof pipeFd === 'number' ? new BinaryFrameChannel(pipeFd, (error) => this.kill(error)) : null
    this.memoryWatch = memory ? setInterval(() => this.checkMemory(memory), limits.memoryCheckEveryMs) : null
    this.memoryWatch?.unref()
    this.ready.promise.catch(() => {})
  }

  get pid() {
    return this.child.pid
  }

  get exited() {
    return this.child.exited
  }

  get alive() {
    return this.running && this.ended === null
  }

  get hasRoom() {
    return this.alive && !this.draining && this.sessions.size < MAX_SESSIONS_PER_HOST
  }

  waitUntilReady() {
    return this.ready.promise
  }

  peakMemory() {
    if (this.memory && this.running) this.readMemory(this.memory)
    return this.peakBytes
  }

  async open(target: LaunchTarget, start: SessionStart): Promise<ConnectorSession> {
    this.clearIdleTimer()
    const id = ++this.nextSession
    const session = new PooledSession(id, this, start, this.limits.graceMs)
    this.sessions.set(id, session)
    try {
      await session.launch(target)
      return session
    } catch (error) {
      await session.close()
      throw error
    }
  }

  releaseSession(id: number) {
    this.sessions.delete(id)
    if (this.sessions.size === 0 && this.alive && !this.draining) this.scheduleIdleShutdown()
  }

  sendToSession(session: number, message: ToConnector) {
    this.send({ type: 'session', session, message })
  }

  async close(reason = 'The engine is closing') {
    this.draining = true
    this.clearIdleTimer()
    const stop = abortError(reason)
    if (this.ended === null && this.running) {
      this.send({ type: 'shutdown', reason: wireError(stop) })
      this.ended = stop
      void this.failAll(stop)
    }
    const exited = await settlesWithin(this.child.exited, this.limits.graceMs)
    if (!exited) this.kill(stop)
    await this.child.exited
  }

  kill(reason: Error) {
    this.draining = true
    this.clearIdleTimer()
    this.ended ??= reason
    this.binaryPipe?.fail(this.ended)
    void this.failAll(this.ended)
    this.child.kill('SIGKILL')
  }

  private receive(envelope: FromPool) {
    switch (envelope.type) {
      case 'poolReady':
        this.ready.resolve()
        return
      case 'session':
        this.sessions.get(envelope.session)?.receive(envelope.message)
        return
      case 'sessionClosed':
        this.sessions.get(envelope.session)?.markClosed()
        return
      case 'crashed':
        this.ended ??= crashedWith(errorFromWire(envelope.error))
        return
    }
  }

  private scheduleIdleShutdown() {
    this.clearIdleTimer()
    this.idleTimer = setTimeout(() => {
      if (this.sessions.size === 0) void this.close('The pooled connector host went idle')
    }, this.idleTimeoutMs)
    this.idleTimer.unref()
  }

  private clearIdleTimer() {
    if (!this.idleTimer) return
    clearTimeout(this.idleTimer)
    this.idleTimer = null
  }

  private checkMemory(read: MemoryReader) {
    const used = this.readMemory(read)
    const cap = this.limits.memoryBytes * Math.min(2, Math.max(1, this.sessions.size))
    if (used === null || used <= cap) return
    this.kill(memoryExceededError(cap))
  }

  private readMemory(read: MemoryReader) {
    const used = read(this.child.pid)
    if (used !== null) this.peakBytes = Math.max(this.peakBytes ?? 0, used)
    return used
  }

  private channelClosed() {
    if (!this.running) return
    const kill = setTimeout(() => this.kill(channelKeptRunningError()), this.limits.graceMs)
    void this.child.exited.then(() => clearTimeout(kill))
  }

  private async failAll(reason: Error) {
    await Promise.all([...this.sessions.values()].map((session) => session.failFromHost(reason)))
  }

  private async exitedWith(code: number | null, signal: number | NodeJS.Signals | null) {
    this.running = false
    this.clearIdleTimer()
    if (this.memoryWatch) clearInterval(this.memoryWatch)
    this.ended ??= unexpectedExit(code, signal)
    const error = this.ended
    this.binaryPipe?.fail(error)
    this.ready.reject(error)
    await this.failAll(error)
  }

  private send(message: ToPool) {
    if (!this.running || this.child.killed) return
    try {
      this.child.send(message)
    } catch (error) {
      // Bun: send() throws once the channel has closed, which a dying process's does before onExit reports how it ended.
      if (!isChannelClosed(error)) throw error
    }
  }
}

interface PoolOptions {
  command: () => string[]
  limits: ConnectorLimits
  memory: MemoryReader | null
  pids: ConnectorPids | null
  idleTimeoutMs?: number
}

export class PooledConnectorPool {
  private readonly hosts = new Set<PooledConnectorHost>()
  private closing = false
  private readonly idleTimeoutMs: number

  constructor(private readonly options: PoolOptions) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_SHUTDOWN_MS
  }

  async open(target: LaunchTarget, start: SessionStart): Promise<ConnectorSession> {
    if (this.closing) throw new Error('The engine is closing, so no connector starts')
    const host = this.acquireHost()
    return host.open(target, start)
  }

  async close() {
    this.closing = true
    await Promise.all([...this.hosts].map((host) => host.close('The engine is closing')))
  }

  private acquireHost() {
    for (const host of this.hosts) {
      if (host.hasRoom) return host
    }
    const host = new PooledConnectorHost({
      command: this.options.command(),
      limits: this.options.limits,
      memory: this.options.memory,
      idleTimeoutMs: this.idleTimeoutMs,
    })
    this.hosts.add(host)
    this.options.pids?.added(host.pid)
    void host.exited.then(() => {
      this.hosts.delete(host)
      this.options.pids?.removed(host.pid)
    })
    return host
  }
}
