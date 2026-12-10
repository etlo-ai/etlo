import { errorMessage, redact } from '@etlo/connector-sdk/redact'
import type { BrowserHost, HostCall, HostReply } from '@etlo/engine'

const HOST_PATH = '/api/browser-host'
const HOST_PROTOCOL = 'etlo-browser-host'
const TOKEN_PROTOCOL_PREFIX = 'etlo-token.'
const HOST_CONNECTED = JSON.stringify({ connected: true })

// HTTP: a WebSocket subprotocol is an RFC 6455 token, one or more of these characters.
const SUBPROTOCOL = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

const MAX_RETRY_MS = 30_000

export interface LinkTarget {
  url: string
  token: string
}

interface EngineSource {
  onChange(listener: (engine: LinkTarget) => void): () => void
}

export interface LinkedHost extends BrowserHost {
  closeAll(): Promise<void>
}

export interface HostLinkOptions {
  host: LinkedHost
  engines: EngineSource
  log: (level: 'info' | 'warn', message: string) => void
}

export class HostLink {
  private socket: WebSocket | null = null
  private retry: ReturnType<typeof setTimeout> | null = null
  private retryMs = 1_000
  private readonly host: LinkedHost
  private readonly log: HostLinkOptions['log']
  private readonly unsubscribe: () => void

  constructor({ host, engines, log }: HostLinkOptions) {
    this.host = host
    this.log = log
    this.unsubscribe = engines.onChange((engine) => this.connect(engine))
  }

  close() {
    this.unsubscribe()
    this.leave()
  }

  private connect(target: LinkTarget) {
    this.leave()
    this.retryMs = 1_000
    this.open(target)
  }

  private leave() {
    if (this.retry) clearTimeout(this.retry)
    this.retry = null
    const socket = this.socket
    this.socket = null
    if (!socket) return
    socket.close()
    void this.host.closeAll()
  }

  private open(target: LinkTarget) {
    const url = `${target.url.replace(/^http/, 'ws')}${HOST_PATH}`
    if (!SUBPROTOCOL.test(target.token)) {
      this.log(
        'warn',
        "The browser host can't connect: the engine's launch token holds characters a WebSocket subprotocol " +
          "can't carry. Start the engine with a token of letters, digits and - _ . ~ only.",
      )
      return
    }
    let socket: WebSocket
    try {
      socket = new WebSocket(url, [HOST_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${target.token}`])
    } catch (error) {
      const reason = redact(errorMessage(error), { token: target.token })
      this.log('warn', `The browser host can't connect to the engine: ${reason}`)
      return
    }
    this.socket = socket
    socket.addEventListener('message', (event) => {
      const text = String(event.data)
      if (text === HOST_CONNECTED) {
        this.retryMs = 1_000
        this.log('info', 'The browser host is connected to the engine')
        return
      }
      void answer(this.host, text).then((reply) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(reply))
      })
    })
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return
      this.socket = null
      void this.host.closeAll()
      this.log('warn', `The browser host lost the engine; trying again in ${this.retryMs / 1000} s`)
      this.retry = setTimeout(() => this.open(target), this.retryMs)
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS)
    })
  }
}

async function answer(host: BrowserHost, text: string): Promise<HostReply> {
  const call = JSON.parse(text) as HostCall
  try {
    // TypeScript: a call's arguments are its operation's own, which the HostCall union can't tell the compiler.
    const operation = host[call.op] as (...args: unknown[]) => Promise<unknown>
    const result = await operation.apply(host, call.args)
    return { id: call.id, result: result ?? null }
  } catch (error) {
    return { id: call.id, error: errorMessage(error) }
  }
}
