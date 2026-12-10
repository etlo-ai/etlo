import {
  errorMessage,
  type ExtractedPage,
  type PageVisit,
  type SelectorExtraction,
} from '@etlo/connector-sdk'
import type { InPageRequest, InPageResponse, PageChannel } from '../connector-side/page-channel.ts'
import type { PageText } from '@etlo/connector-sdk/page-inspection'
import type { Logger } from '../shared/log.ts'
import type {
  BrowserHost,
  CapturedRequest,
  HostCall,
  HostReply,
  HostSessionOptions,
  ScrolledPage,
} from './protocol.ts'

export interface PartitionLedger {
  notePartition(partition: string): void
  markForForgetting(partition: string): void
  partitionForgotten(partition: string): void
  partitions(): { partition: string; forget: boolean }[]
}

export const TEST_PARTITION_PREFIX = 'test:'

export class BrowserHosts {
  private current: BrowserHost | null = null

  constructor(
    private readonly ledger: PartitionLedger,
    private readonly log: Logger,
  ) {}

  connect(host: BrowserHost) {
    if (this.current) return null
    this.current = host
    void this.forgetLeft(host)
    return () => {
      if (this.current === host) this.current = null
    }
  }

  async forget(partition: string) {
    try {
      this.ledger.markForForgetting(partition)
    } catch (error: unknown) {
      this.log.warn(
        `Couldn't mark the website session ${partition} for forgetting (${errorMessage(error)}). ` +
          'A browser host connected now forgets it; one that connects later keeps its cookies.',
      )
    }
    if (this.current) await this.forgetIn(this.current, partition)
  }

  async forgetOrphanedTests(exists: (connector: string) => Promise<boolean>) {
    for (const { partition } of this.knownPartitions()) {
      if (!partition.startsWith(TEST_PARTITION_PREFIX)) continue
      if (await exists(partition.slice(TEST_PARTITION_PREFIX.length))) continue
      await this.forget(partition)
    }
  }

  private async forgetLeft(host: BrowserHost) {
    for (const { partition, forget } of this.knownPartitions()) {
      if (forget) await this.forgetIn(host, partition)
    }
  }

  private knownPartitions() {
    try {
      return this.ledger.partitions()
    } catch (error: unknown) {
      this.log.warn(
        `Couldn't read the website sessions to forget (${errorMessage(error)}). ` +
          'Sessions waiting to be forgotten keep their cookies until the next browser host connects or the engine restarts.',
      )
      return []
    }
  }

  private async forgetIn(host: BrowserHost, partition: string) {
    try {
      await host.forget(partition)
      this.ledger.partitionForgotten(partition)
    } catch {}
  }

  get connected() {
    return this.current !== null
  }

  get host() {
    return this.current
  }

  page(options: HostSessionOptions) {
    try {
      this.ledger.notePartition(options.partition)
    } catch (error: unknown) {
      this.log.warn(
        `Couldn't note the website session ${options.partition} (${errorMessage(error)}). ` +
          'Deleting its source or connector may leave its cookies behind.',
      )
    }
    return new HostPage(() => this.current, options)
  }

  async handOver(from: string, to: string) {
    await this.current?.handOver(from, to)
  }
}

export class HostPage implements PageChannel {
  private readonly session = crypto.randomUUID()
  private opened: { host: BrowserHost; ready: Promise<void> } | null = null

  constructor(
    private readonly currentHost: () => BrowserHost | null,
    private readonly options: HostSessionOptions,
  ) {}

  async navigate(url: string): Promise<PageVisit> {
    const host = await this.host()
    return host.navigate(this.session, url)
  }

  async fetch(request: InPageRequest): Promise<InPageResponse> {
    const host = await this.host()
    return host.fetch(this.session, request)
  }

  async signIn(url: string): Promise<PageVisit> {
    const host = await this.host()
    return host.signIn(this.session, url)
  }

  async extract(extraction: SelectorExtraction): Promise<ExtractedPage> {
    const host = await this.host()
    return host.extract(this.session, extraction)
  }

  async readStream(stream: string | null) {
    const host = await this.host()
    return host.readStream(this.session, stream)
  }

  async show() {
    const host = await this.host()
    return host.show(this.session)
  }

  async requests() {
    const host = await this.host()
    return host.requests(this.session)
  }

  async responseBody(request: string) {
    const host = await this.host()
    return host.responseBody(this.session, request)
  }

  async click(selector: string) {
    const host = await this.host()
    return host.click(this.session, selector)
  }

  async scroll() {
    const host = await this.host()
    return host.scroll(this.session)
  }

  async read(selector: string | undefined, limitChars: number) {
    const host = await this.host()
    return host.read(this.session, selector, limitChars)
  }

  async close() {
    if (!this.opened) return
    await this.opened.host.close(this.session).catch(() => {})
  }

  private async host() {
    const host = this.currentHost()
    this.opened ??= host ? { host, ready: host.open(this.session, this.options) } : null
    if (!this.opened || this.opened.host !== host) {
      throw new Error(
        'The browser host disconnected: the desktop app closed or restarted. Sync again once it is open.',
      )
    }
    await this.opened.ready
    return host
  }
}

const REPLY_TIMEOUT_MS = 120_000

const SIGN_IN_TIMEOUT_MS = 30 * 60_000

export class SocketHost implements BrowserHost {
  private readonly pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  private nextId = 0
  private gone: Error | null = null

  constructor(private readonly send: (text: string) => void) {}

  open(session: string, options: HostSessionOptions) {
    return this.call<void>({ id: 0, op: 'open', args: [session, options] })
  }

  navigate(session: string, url: string) {
    return this.call<PageVisit>({ id: 0, op: 'navigate', args: [session, url] })
  }

  fetch(session: string, request: InPageRequest) {
    return this.call<InPageResponse>({ id: 0, op: 'fetch', args: [session, request] })
  }

  signIn(session: string, url: string) {
    return this.call<PageVisit>({ id: 0, op: 'signIn', args: [session, url] }, SIGN_IN_TIMEOUT_MS)
  }

  extract(session: string, extraction: SelectorExtraction) {
    return this.call<ExtractedPage>({ id: 0, op: 'extract', args: [session, extraction] })
  }

  readStream(session: string, stream: string | null) {
    return this.call<void>({ id: 0, op: 'readStream', args: [session, stream] })
  }

  close(session: string) {
    return this.call<void>({ id: 0, op: 'close', args: [session] })
  }

  forget(partition: string) {
    return this.call<void>({ id: 0, op: 'forget', args: [partition] })
  }

  show(session: string) {
    return this.call<void>({ id: 0, op: 'show', args: [session] })
  }

  requests(session: string) {
    return this.call<CapturedRequest[]>({ id: 0, op: 'requests', args: [session] })
  }

  responseBody(session: string, request: string) {
    return this.call<string>({ id: 0, op: 'responseBody', args: [session, request] })
  }

  click(session: string, selector: string) {
    return this.call<PageVisit>({ id: 0, op: 'click', args: [session, selector] })
  }

  scroll(session: string) {
    return this.call<ScrolledPage>({ id: 0, op: 'scroll', args: [session] })
  }

  read(session: string, selector: string | undefined, limitChars: number) {
    return this.call<PageText>({ id: 0, op: 'read', args: [session, selector, limitChars] })
  }

  handOver(from: string, to: string) {
    return this.call<void>({ id: 0, op: 'handOver', args: [from, to] })
  }

  receive(text: string) {
    let reply: HostReply
    try {
      reply = JSON.parse(text) as HostReply
    } catch {
      return
    }
    const call = this.pending.get(reply.id)
    if (!call) return
    this.pending.delete(reply.id)
    if ('error' in reply) call.reject(new Error(reply.error))
    else call.resolve(reply.result)
  }

  disconnected() {
    this.gone = new Error('The browser host disconnected before it answered')
    for (const call of this.pending.values()) call.reject(this.gone)
    this.pending.clear()
  }

  private async call<T>(call: HostCall, timeoutMs = REPLY_TIMEOUT_MS): Promise<T> {
    if (this.gone) throw this.gone
    const id = ++this.nextId
    const reply = Promise.withResolvers<unknown>()
    this.pending.set(id, reply)
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reply.reject(new Error(`The browser host didn't answer ${call.op} within ${timeoutMs / 1000} s`))
    }, timeoutMs)
    try {
      this.send(JSON.stringify({ ...call, id }))
      return (await reply.promise) as T
    } finally {
      clearTimeout(timer)
    }
  }
}
