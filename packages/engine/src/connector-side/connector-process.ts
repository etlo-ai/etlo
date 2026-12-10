import {
  CommittedStates,
  encodeColumnarFrame,
  encodeColumnarPipeFrame,
  type CallContext,
  type CallHooks,
  type Connector,
  type ExtractedPage,
  type PageVisit,
} from '@etlo/connector-sdk'
import type { InPageResponse, PageChannel, PageOp } from './page-channel.ts'
import {
  errorFromWire,
  wireError,
  type BatchMessage,
  type CallMessage,
  type ContextRef,
  type FiredHook,
  type FromConnector,
  type HookName,
  type ToConnector,
} from './protocol.ts'
import type { LaunchTarget, SessionStart } from './session-start.ts'
import { builtinSessionFromStart, sessionFromStart, type StartedSession } from './session-from-start.ts'
import { Waiter } from './waiter.ts'

export const SYNC_WINDOW = 2
const TEST_WINDOW = 1

type Session = StartedSession

class RunningCall {
  readonly abort = new AbortController()
  readonly committed = new CommittedStates()
  private unacknowledged = 0
  private readonly room = new Waiter()

  constructor(
    readonly id: number,
    private readonly window: number,
  ) {
    this.abort.signal.addEventListener('abort', () => this.room.wake(), { once: true })
  }

  sent() {
    this.unacknowledged++
  }

  acknowledged() {
    this.unacknowledged--
    this.room.wake()
  }

  async mayGoOn() {
    while (!this.abort.signal.aborted && this.unacknowledged >= this.window) await this.room.next()
  }
}

export class ConnectorProcess {
  private session: Session | null = null
  private starting: Promise<void> | null = null
  private target: LaunchTarget | null = null
  private window = SYNC_WINDOW
  private useBinaryPipe = false
  private nextFrameSeq = 0
  private readonly calls = new Map<number, RunningCall>()
  private readonly contexts = new Map<number, CallContext>()
  private readonly questions = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  private nextQuestion = 0
  private readonly stopping = new AbortController()

  private readonly allocateSeq: () => number

  constructor(
    private readonly builtins: Connector[],
    private readonly send: (message: FromConnector) => void,
    private readonly exit: () => void,
    private readonly writeBinary?: (envelope: Uint8Array) => Promise<void>,
    allocateSeq?: () => number,
  ) {
    this.allocateSeq = allocateSeq ?? (() => ++this.nextFrameSeq)
  }

  receive(message: ToConnector) {
    switch (message.type) {
      case 'start':
        this.start(message.target, message.start, Boolean(message.binaryPipe))
        return
      case 'call':
        void this.answer(message.call, (call) => this.run(call, message))
        return
      case 'plannedRequests':
        void this.answer(message.call, () => this.liveSession().plannedRequests())
        return
      case 'ack':
        this.calls.get(message.call)?.acknowledged()
        return
      case 'committed':
        this.calls.get(message.call)?.committed.committed(message.state)
        return
      case 'abort':
        this.calls.get(message.call)?.abort.abort(errorFromWire(message.reason))
        return
      case 'answer':
        this.answered(message.question, message.error, message.result)
        return
      case 'stop':
        this.stop(errorFromWire(message.reason))
        return
    }
  }

  private stop(reason: Error) {
    this.stopping.abort(reason)
    for (const call of this.calls.values()) call.abort.abort(reason)
    this.exitOnceIdle()
  }

  private exitOnceIdle() {
    if (this.stopping.signal.aborted && this.calls.size === 0) this.exit()
  }

  private start(target: LaunchTarget, start: SessionStart, binaryPipe: boolean) {
    this.window = start.limits.test ? TEST_WINDOW : SYNC_WINDOW
    this.target = target
    this.useBinaryPipe = binaryPipe && this.writeBinary !== undefined
    if (target.kind === 'builtin') {
      try {
        this.session = builtinSessionFromStart(target, start, this.builtins, this.page)
        this.send({ type: 'started' })
      } catch (error) {
        this.send({ type: 'started', error: wireError(error) })
      }
      return
    }
    const pending = sessionFromStart(target, start, this.builtins, this.page).then(
      (session) => {
        this.session = session
        this.starting = null
        this.send({ type: 'started' })
      },
      (error: unknown) => {
        this.starting = null
        this.send({ type: 'started', error: wireError(error) })
      },
    )
    this.starting = pending
  }

  private async answer(id: number, run: (call: RunningCall) => Promise<unknown>) {
    const call = new RunningCall(id, this.window)
    this.calls.set(call.id, call)
    try {
      if (this.starting) await this.starting
      const result = await run(call)
      this.send({ type: 'done', call: call.id, result })
    } catch (error) {
      this.send({ type: 'failed', call: call.id, error: wireError(error) })
    } finally {
      call.committed.end()
      this.calls.delete(call.id)
      this.exitOnceIdle()
    }
  }

  private async run(call: RunningCall, message: CallMessage) {
    const session = this.liveSession()
    const ctx = this.contextOf(message.context)
    ctx.signal = AbortSignal.any([call.abort.signal, this.stopping.signal])
    switch (message.method) {
      case 'check':
        return session.check(ctx)
      case 'test':
        return session.test(ctx)
      case 'discover':
        return session.discover(ctx, message.request)
      case 'read':
        return this.read(
          call,
          session.read(ctx, message.request),
          this.usesJsonRecords(message.request.stream.name),
        )
      case 'readSource':
        return this.read(
          call,
          session.readSource(ctx, { ...message.request, committed: call.committed }),
          false,
        )
      case 'options':
        return session.options(ctx, message.request)
      case 'account':
        return session.account(ctx)
      case 'tables':
        return session.tables(ctx)
      case 'readiness':
        return session.readiness(ctx, message.request)
      case 'cleanUp':
        return session.cleanUp(ctx, message.request)
    }
  }

  private liveSession() {
    if (this.session) return this.session
    throw new Error(
      "A call came before the session started, which is a bug in the engine's connector launcher: report it",
    )
  }

  private usesJsonRecords(streamName: string) {
    if (this.target?.kind !== 'declarative') return false
    const stream = this.target.spec.streams.find((candidate) => candidate.name === streamName)
    return stream === undefined ? this.target.spec.streamTemplates.length > 0 : stream.script === undefined
  }

  private async read(call: RunningCall, messages: AsyncIterable<BatchMessage>, jsonRecords: boolean) {
    for await (const message of messages) {
      if (message.type === 'columns') {
        const stream = 'stream' in message ? message.stream : undefined
        if (this.useBinaryPipe && this.writeBinary) {
          const seq = this.allocateSeq()
          await this.writeBinary(encodeColumnarPipeFrame(call.id, seq, message.batch, stream))
          this.send({ type: 'batchBin', call: call.id, seq })
        } else {
          this.send({
            type: 'batchColumns',
            call: call.id,
            frame: encodeColumnarFrame(message.batch, stream),
          })
        }
      } else if (jsonRecords && message.type === 'records') {
        this.send({ type: 'batchJson', call: call.id, json: JSON.stringify(message.records) })
      } else {
        this.send({ type: 'batch', call: call.id, message })
      }
      call.sent()
      await call.mayGoOn()
      if (call.abort.signal.aborted) break
    }
  }

  private contextOf({ number, hooks = [] }: ContextRef) {
    const known = this.contexts.get(number)
    if (known) return known
    const fire =
      (hook: FiredHook) =>
      (...args: unknown[]) =>
        this.send({ type: 'hook', context: number, hook, args })
    const optional: Required<Omit<CallHooks, 'log' | 'debug'>> = {
      trace: fire('trace'),
      waitingUntil: fire('waitingUntil'),
      credentialObtained: fire('credentialObtained'),
      secretReplaced: (key, value) => this.ask(number, key, value),
      inspect: fire('inspect'),
      ruleMatched: fire('ruleMatched'),
      partitionsRead: fire('partitionsRead'),
      requestBudgetSpent: fire('requestBudgetSpent'),
    }
    const present = Object.fromEntries(hooks.map((name: HookName) => [name, optional[name]]))
    const ctx: CallContext = {
      ...present,
      log: fire('log'),
      debug: fire('debug'),
      secrets: {},
      signal: this.stopping.signal,
    }
    this.contexts.set(number, ctx)
    return ctx
  }

  private async ask(context: number, key: string, value: string) {
    await this.question((question) => ({ type: 'secretReplaced', context, question, key, value }))
  }

  private readonly page: PageChannel = {
    navigate: async (url) => (await this.pageOp({ op: 'navigate', url })) as PageVisit,
    fetch: async (request) => (await this.pageOp({ op: 'fetch', request })) as InPageResponse,
    extract: async (extraction) => (await this.pageOp({ op: 'extract', extraction })) as ExtractedPage,
  }

  private pageOp(op: PageOp) {
    return this.question((question) => ({ type: 'page', question, op }))
  }

  private question(ask: (question: number) => FromConnector) {
    const question = ++this.nextQuestion
    const answer = Promise.withResolvers<unknown>()
    this.questions.set(question, answer)
    this.send(ask(question))
    return answer.promise
  }

  private answered(question: number, error: string | undefined, result: unknown) {
    const answer = this.questions.get(question)
    this.questions.delete(question)
    if (error === undefined) answer?.resolve(result)
    else answer?.reject(new Error(error))
  }
}

export async function runConnectorProcess(builtins?: Connector[]) {
  const send = process.send?.bind(process)
  if (!send) throw new Error('The connector process is started by the engine, with an IPC channel')
  builtins ??= (await import('@etlo/connectors')).builtInConnectors
  let binarySink: ReturnType<ReturnType<typeof Bun.file>['writer']> | null = null
  const writeBinary = async (envelope: Uint8Array) => {
    binarySink ??= Bun.file(3).writer()
    await binarySink.write(envelope)
    await binarySink.flush()
  }
  const side = new ConnectorProcess(
    builtins,
    (message) => send(message),
    () => process.exit(0),
    writeBinary,
  )
  process.on('message', (message: ToConnector) => side.receive(message))
  process.on('disconnect', () => process.exit(0))
  const crashed = (error: unknown) => reportCrash(send, error)
  process.on('uncaughtException', crashed)
  process.on('unhandledRejection', crashed)
  send({ type: 'ready' } satisfies FromConnector)
}

const UNTIL_THE_CRASH_REACHES_THE_ENGINE_MS = 1_000

function reportCrash(send: NonNullable<typeof process.send>, error: unknown) {
  const exit = () => process.exit(1)
  setTimeout(exit, UNTIL_THE_CRASH_REACHES_THE_ENGINE_MS)
  try {
    send({ type: 'crashed', error: wireError(error) } satisfies FromConnector, undefined, undefined, exit)
  } catch {
    exit()
  }
}
