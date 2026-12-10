import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  errorMessage,
  redact,
  type Account,
  type DatabaseTable,
  type DiscoverRequest,
  type CallContext,
  type ConnectionTest,
  type OptionList,
  type OptionsRequest,
  type PlannedRequest,
  type ReadMessage,
  type LeftInSource,
  type ReadinessRequest,
  type ReadRequest,
  type SourceReadiness,
  type SourceReadMessage,
  type SourceReadRequest,
  type StreamSchema,
} from '@etlo/connector-sdk'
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
import { runPageOp, type PageOp } from '../connector-side/page-channel.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { BinaryFrameChannel } from './binary-pipe.ts'
import { CallInbox } from './call-inbox.ts'
import { connectorLimits, type ConnectorLimits } from './limits.ts'
import { ConnectorPids } from './connector-pids.ts'
import type { ConnectorLauncher, ConnectorSession, SessionPage } from './launcher.ts'
import { isPoolableDeclarative, PooledConnectorPool } from './pooled-host.ts'
import { cgroupMemoryCap, connectorMemoryLimit, memoryReader, type MemoryReader } from './process-memory.ts'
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

interface PendingCall {
  call: number
  inbox: CallInbox
}

interface SessionOptions {
  start: SessionStart
  command: string[]
  limits: ConnectorLimits
  memory: MemoryReader | null
  page?: SessionPage
}

class SubprocessSession implements ConnectorSession {
  private readonly child: Bun.Subprocess<'ignore', 'ignore', 'ignore'>
  private readonly binaryPipe: BinaryFrameChannel | null
  private readonly ready = Promise.withResolvers<void>()
  private readonly starting = Promise.withResolvers<void>()
  private readonly calls = new Map<number, CallInbox>()
  private readonly contextNumbers = new Map<CallContext, number>()
  private readonly contexts = new Map<number, CallContext>()
  private readonly liveCalls = new Map<number, PendingCall>()
  private nextCall = 0
  private nextContext = 0
  private ended: Error | null = null
  private running = true
  private readonly saving = new Set<Promise<void>>()
  private readonly start: SessionStart
  private readonly page: SessionPage | undefined
  private readonly limits: ConnectorLimits
  private readonly memoryWatch: Timer | null
  private readonly memory: MemoryReader | null
  private peakBytes: number | null = null

  constructor({ start, command, limits, memory, page }: SessionOptions) {
    this.start = start
    this.page = page
    this.limits = limits
    this.memory = memory
    const usePipe = process.platform !== 'win32'
    this.child = Bun.spawn(command, {
      env: { ...process.env, ...TRUSTING_THE_SYSTEMS_AUTHORITIES },
      serialization: 'advanced',
      ipc: (message: FromConnector) => this.receive(message),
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
    this.starting.promise.catch(() => {})
  }

  get exited() {
    return this.child.exited
  }

  get pid() {
    return this.child.pid
  }

  peakMemory() {
    if (this.memory && this.running) this.readMemory(this.memory)
    return this.peakBytes
  }

  takesCalls() {
    return this.ended === null
  }

  async launch(target: LaunchTarget) {
    await this.ready.promise
    this.send({ type: 'start', target, start: this.start, binaryPipe: this.binaryPipe !== null })
    await this.starting.promise
  }

  async check(ctx: CallContext) {
    await this.answer(ctx, { method: 'check' })
  }

  async test(ctx: CallContext) {
    const tested = await this.answer(ctx, { method: 'test' })
    return tested as ConnectionTest
  }

  async discover(ctx: CallContext, request: DiscoverRequest) {
    const streams = await this.answer(ctx, { method: 'discover', request })
    return streams as StreamSchema[]
  }

  async options(ctx: CallContext, request: OptionsRequest) {
    const list = await this.answer(ctx, { method: 'options', request })
    return list as OptionList
  }

  async account(ctx: CallContext) {
    const account = await this.answer(ctx, { method: 'account' })
    return account as Account
  }

  async tables(ctx: CallContext) {
    const tables = await this.answer(ctx, { method: 'tables' })
    return tables as DatabaseTable[]
  }

  async readiness(ctx: CallContext, request: ReadinessRequest) {
    const readiness = await this.answer(ctx, { method: 'readiness', request })
    return readiness as SourceReadiness
  }

  async cleanUp(ctx: CallContext, request: ReadinessRequest) {
    const left = await this.answer(ctx, { method: 'cleanUp', request })
    return left as LeftInSource[]
  }

  async plannedRequests() {
    const { call, inbox } = this.registered()
    if (!inbox.settled) this.send({ type: 'plannedRequests', call })
    try {
      const planned = await inbox.result()
      return planned as PlannedRequest[]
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

  async close(reason = 'The session closed') {
    const stop = abortError(reason)
    if (this.ended === null && this.running) {
      this.send({ type: 'stop', reason: wireError(stop) })
      this.ended = stop
      void this.failCalls(stop)
    }
    const exited = await settlesWithin(this.child.exited, this.limits.graceMs)
    if (!exited) this.kill(stop)
    await this.child.exited
    await this.binaryPipe?.done
    await Promise.all(this.saving)
    await this.page?.close()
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
    const inbox = new CallInbox(this.binaryPipe)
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
    const kill = setTimeout(() => this.kill(reason), this.limits.graceMs)
    inbox.over.signal.addEventListener('abort', () => clearTimeout(kill), { once: true })
  }

  private checkMemory(read: MemoryReader) {
    const used = this.readMemory(read)
    if (used === null || used <= this.limits.memoryBytes) return
    this.kill(memoryExceededError(this.limits.memoryBytes))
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

  private kill(reason: Error) {
    this.ended ??= reason
    void this.failCalls(this.ended)
    this.child.kill('SIGKILL')
  }

  private async failCalls(reason: Error) {
    await Promise.all(this.saving)
    this.binaryPipe?.fail(reason)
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

  private receive(message: FromConnector) {
    switch (message.type) {
      case 'ready':
        this.ready.resolve()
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
        void this.forward(message.question, message.op)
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
    else this.binaryPipe?.discard(seq)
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
      this.failCall(message.context, error)
    }
  }

  private failCall(context: number, error: unknown) {
    const live = this.liveCalls.get(context)
    if (!live) return
    live.inbox.settle({ error: asError(error) })
    this.send({ type: 'abort', call: live.call, reason: wireError(error) })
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

  private async forward(question: number, op: PageOp) {
    try {
      if (!this.page) throw new Error('This connector has no page: only a browser connector opens one')
      const result = await runPageOp(this.page, op)
      this.send({ type: 'answer', question, result })
    } catch (error) {
      this.send({ type: 'answer', question, error: redact(errorMessage(error), this.start.secrets) })
    }
  }

  private async exitedWith(code: number | null, signal: number | NodeJS.Signals | null) {
    this.running = false
    if (this.memoryWatch) clearInterval(this.memoryWatch)
    this.ended ??= unexpectedExit(code, signal)
    const error = this.ended
    this.ready.reject(error)
    this.starting.reject(error)
    await this.failCalls(error)
  }

  private send(message: ToConnector) {
    if (!this.running || this.child.killed) return
    try {
      this.child.send(message)
    } catch (error) {
      // Bun: send() throws once the channel has closed, which a dying process's does before onExit reports how it ended.
      if (!isChannelClosed(error)) throw error
    }
  }
}

interface SubprocessLauncherOptions {
  testEntry?: string
  limits?: Partial<ConnectorLimits>
  pidFile?: string
}

// Bun: a compiled executable's own modules live under /$bunfs/, and under B:\~BUN\ (either slash) on Windows.
const COMPILED_MODULE = /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/
const CONNECTOR_BINARY = process.platform === 'win32' ? 'etlo-connector.exe' : 'etlo-connector'

export class SubprocessLauncher implements ConnectorLauncher {
  private readonly limits: ConnectorLimits
  private readonly memory = memoryReader()
  private readonly live = new Set<SubprocessSession>()
  private readonly pool: PooledConnectorPool | null
  private closing = false
  private readonly pids: ConnectorPids | null

  constructor(private readonly options: SubprocessLauncherOptions = {}) {
    const limits = connectorLimits(options.limits)
    const memoryBytes = connectorMemoryLimit(limits.memoryBytes, cgroupMemoryCap())
    this.limits = { ...limits, memoryBytes }
    this.pids = options.pidFile ? new ConnectorPids(options.pidFile) : null
    this.pool = options.testEntry
      ? null
      : new PooledConnectorPool({
          command: () => this.command('pooled'),
          limits: this.limits,
          memory: this.memory,
          pids: this.pids,
        })
  }

  async open(target: LaunchTarget, start: SessionStart, page?: SessionPage): Promise<ConnectorSession> {
    if (this.closing) throw new Error('The engine is closing, so no connector starts')
    if (this.pool && isPoolableDeclarative(target, page)) {
      return this.pool.open(target, start)
    }
    const command = this.command('dedicated')
    const options: SessionOptions = { start, command, limits: this.limits, memory: this.memory }
    if (page) options.page = page
    const session = new SubprocessSession(options)
    this.track(session)
    try {
      await session.launch(target)
    } catch (error) {
      await session.close()
      throw error
    }
    return session
  }

  async close() {
    this.closing = true
    const closing = [...this.live].map((session) => session.close('The engine is closing'))
    if (this.pool) closing.push(this.pool.close())
    await Promise.all(closing)
  }

  private track(session: SubprocessSession) {
    this.live.add(session)
    this.pids?.added(session.pid)
    void session.exited.then(() => {
      this.live.delete(session)
      this.pids?.removed(session.pid)
    })
  }

  // Bun: Bun.main is the test file under bun test, so connector-main.ts is found from this module.
  private command(mode: 'dedicated' | 'pooled') {
    const marker = this.pids?.marker ?? []
    if (this.options.testEntry) return [process.execPath, this.options.testEntry, ...marker]
    if (COMPILED_MODULE.test(import.meta.path)) {
      const sibling = join(dirname(process.execPath), CONNECTOR_BINARY)
      if (existsSync(sibling)) {
        return mode === 'pooled' ? [sibling, 'pooled', ...marker] : [sibling, ...marker]
      }
      return [process.execPath, mode === 'pooled' ? 'connector-pool' : 'connector', ...marker]
    }
    const entry = fileURLToPath(new URL('../startup/connector-main.ts', import.meta.url))
    return mode === 'pooled'
      ? [process.execPath, '--smol', entry, 'pooled', ...marker]
      : [process.execPath, '--smol', entry, ...marker]
  }
}
