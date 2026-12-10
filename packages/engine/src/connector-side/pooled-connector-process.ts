import type { Connector } from '@etlo/connector-sdk'
import { ConnectorProcess } from './connector-process.ts'
import { errorFromWire, wireError, type FromConnector, type ToConnector, type WireError } from './protocol.ts'

export type ToPool =
  | { type: 'session'; session: number; message: ToConnector }
  | { type: 'shutdown'; reason: WireError }

export type FromPool =
  | { type: 'poolReady' }
  | { type: 'session'; session: number; message: FromConnector }
  | { type: 'sessionClosed'; session: number }
  | { type: 'crashed'; error: WireError }

class PooledConnectorProcess {
  private readonly sessions = new Map<number, ConnectorProcess>()
  private readonly pending = new Map<number, ToConnector[]>()
  private shuttingDown = false
  private loadedBuiltins: Promise<Connector[]> | null = null
  private nextFrameSeq = 0

  constructor(
    private builtins: Connector[] | null,
    private readonly send: (message: FromPool) => void,
    private readonly exit: () => void,
    private readonly writeBinary?: (envelope: Uint8Array) => Promise<void>,
  ) {}

  receive(envelope: ToPool) {
    if (envelope.type === 'shutdown') {
      this.shutdown(envelope.reason)
      return
    }
    const { session, message } = envelope
    if (message.type === 'start') {
      void this.openSession(session, message)
      return
    }
    const existing = this.sessions.get(session)
    if (existing) {
      existing.receive(message)
      return
    }
    const queued = this.pending.get(session)
    if (queued) {
      queued.push(message)
      return
    }
    if (message.type === 'stop') this.send({ type: 'sessionClosed', session })
  }

  private async resolveBuiltins(
    target: Extract<ToConnector, { type: 'start' }>['target'],
  ): Promise<Connector[]> {
    if (target.kind !== 'builtin') return this.builtins ?? []
    if (this.builtins !== null) return this.builtins
    this.loadedBuiltins ??= import('@etlo/connectors').then((mod) => {
      this.builtins = mod.builtInConnectors
      return mod.builtInConnectors
    })
    return this.loadedBuiltins
  }

  private async openSession(session: number, message: Extract<ToConnector, { type: 'start' }>) {
    if (this.shuttingDown) {
      this.send({
        type: 'session',
        session,
        message: { type: 'started', error: wireError(new Error('The connector host is shutting down')) },
      })
      return
    }
    let builtins: Connector[]
    if (message.target.kind === 'builtin' && this.builtins === null) {
      this.pending.set(session, [])
      try {
        builtins = await this.resolveBuiltins(message.target)
      } catch (error) {
        this.pending.delete(session)
        this.send({ type: 'session', session, message: { type: 'started', error: wireError(error) } })
        return
      }
    } else {
      builtins = this.builtins ?? []
    }
    const queued = this.pending.get(session) ?? []
    this.pending.delete(session)
    if (this.shuttingDown) {
      this.send({
        type: 'session',
        session,
        message: { type: 'started', error: wireError(new Error('The connector host is shutting down')) },
      })
      return
    }
    const child = new ConnectorProcess(
      builtins,
      (out) => this.send({ type: 'session', session, message: out }),
      () => this.closeSession(session),
      this.writeBinary,
      () => ++this.nextFrameSeq,
    )
    this.sessions.set(session, child)
    child.receive(message)
    for (const next of queued) child.receive(next)
  }

  private closeSession(session: number) {
    if (!this.sessions.delete(session)) return
    this.send({ type: 'sessionClosed', session })
    if (this.shuttingDown && this.sessions.size === 0) this.exit()
  }

  private shutdown(reason: WireError) {
    this.shuttingDown = true
    if (this.sessions.size === 0) {
      this.exit()
      return
    }
    const stop: ToConnector = { type: 'stop', reason: wireError(errorFromWire(reason)) }
    const active = Array.from(this.sessions.values())
    for (const child of active) child.receive(stop)
  }
}

const CRASH_FLUSH_MS = 1_000

function reportPoolCrash(send: NonNullable<typeof process.send>, error: unknown) {
  const exit = () => process.exit(1)
  setTimeout(exit, CRASH_FLUSH_MS)
  try {
    send({ type: 'crashed', error: wireError(error) } satisfies FromPool, undefined, undefined, exit)
  } catch {
    exit()
  }
}

export function runPooledConnectorProcess(builtins?: Connector[]) {
  const send = process.send?.bind(process)
  if (!send) throw new Error('The pooled connector process is started by the engine, with an IPC channel')
  let binarySink: ReturnType<ReturnType<typeof Bun.file>['writer']> | null = null
  let writeTail = Promise.resolve()
  const writeBinary = (envelope: Uint8Array) => {
    const next = writeTail.then(async () => {
      binarySink ??= Bun.file(3).writer()
      await binarySink.write(envelope)
      await binarySink.flush()
    })
    writeTail = next.catch(() => {})
    return next
  }
  const pool = new PooledConnectorProcess(
    builtins ?? null,
    (message) => send(message),
    () => process.exit(0),
    writeBinary,
  )
  process.on('message', (message: ToPool) => pool.receive(message))
  process.on('disconnect', () => process.exit(0))
  const crashed = (error: unknown) => reportPoolCrash(send, error)
  process.on('uncaughtException', crashed)
  process.on('unhandledRejection', crashed)
  send({ type: 'poolReady' } satisfies FromPool)
}
