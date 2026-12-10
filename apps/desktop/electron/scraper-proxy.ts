import { errorMessage } from '@etlo/connector-sdk/redact'
import { browserRefusal, reachableBrowserAddress, type BrowserRules } from '@etlo/connector-sdk/network'
import {
  createServer,
  request as forward,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'

const PROXY_HEADERS = new Set(['proxy-connection', 'proxy-authorization'])

export class ScraperProxy {
  private constructor(
    private readonly server: Server,
    readonly port: number,
    private readonly sockets: Set<Socket>,
  ) {}

  static async start(rules: () => BrowserRules, refused: (reason: string) => void, signingIn = () => false) {
    const server = createServer(
      (request, response) => void relay(rules(), refused, request, response, signingIn),
    )
    server.on('connect', (request: IncomingMessage, socket: Socket, head: Buffer) => {
      void tunnel(rules(), refused, request, socket, head)
    })
    const sockets = new Set<Socket>()
    server.on('connection', (socket: Socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    return new ScraperProxy(server, port, sockets)
  }

  // Node: closeAllConnections leaves a CONNECT tunnel's socket, which the server handed over and Chromium keeps
  // open, so each socket is destroyed too.
  close() {
    return new Promise<void>((resolve) => {
      this.server.close(() => resolve())
      this.server.closeAllConnections()
      for (const socket of this.sockets) socket.destroy()
    })
  }
}

async function addressFor(rules: BrowserRules, refused: (reason: string) => void, hostname: string) {
  try {
    return await reachableBrowserAddress(rules, hostname)
  } catch (error) {
    refused(errorMessage(error))
    return null
  }
}

// HTTP: over plain HTTP an answer from the proxy would load as the site's page, so a refused request is dropped.
async function relay(
  rules: BrowserRules,
  refused: (reason: string) => void,
  request: IncomingMessage,
  response: ServerResponse,
  signingIn: () => boolean,
) {
  const asked = request.url
  const target = asked !== undefined && URL.canParse(asked) ? new URL(asked) : null
  if (target?.protocol !== 'http:') {
    const named = target ? `${target.origin}${target.pathname}` : 'The address asked for'
    refused(`${named} isn't an http address`)
    response.destroy()
    return
  }
  const method = request.method ?? 'GET'
  // Chromium: Sec-Fetch-Dest is set by the browser, and a page can't set it.
  const script = request.headers['sec-fetch-dest'] === 'script'
  const refusal = browserRefusal(rules, { url: target, method, script, signingIn: signingIn() })
  if (refusal) {
    refused(refusal)
    response.destroy()
    return
  }
  const address = await addressFor(rules, refused, target.hostname)
  if (!address) {
    response.destroy()
    return
  }
  const headers = Object.fromEntries(
    Object.entries(request.headers).filter(([name]) => !PROXY_HEADERS.has(name.toLowerCase())),
  )
  const upstream = forward({
    host: address,
    port: target.port || 80,
    method,
    path: `${target.pathname}${target.search}`,
    headers,
    setHost: false,
  })
  upstream.on('response', (answer) => {
    response.writeHead(answer.statusCode ?? 502, answer.rawHeaders)
    answer.pipe(response)
  })
  upstream.on('error', () => response.destroy())
  request.pipe(upstream)
}

async function tunnel(
  rules: BrowserRules,
  refused: (reason: string) => void,
  request: IncomingMessage,
  socket: Socket,
  head: Buffer,
) {
  socket.on('error', () => socket.destroy())
  const asked = URL.canParse(`http://${request.url}`) ? new URL(`http://${request.url}`) : null
  const address = asked ? await addressFor(rules, refused, asked.hostname) : null
  if (!asked || !address) {
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    return
  }
  const upstream = connect(Number(asked.port || 443), address, () => {
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) upstream.write(head)
    upstream.pipe(socket)
    socket.pipe(upstream)
  })
  upstream.on('error', () => socket.destroy())
  socket.on('close', () => upstream.destroy())
}
