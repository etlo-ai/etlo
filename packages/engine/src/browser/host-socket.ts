import type { Server, ServerWebSocket, WebSocketHandler } from 'bun'
import type { Authenticator } from '../auth/principal.ts'
import type { BrowserHosts } from './browser-hosts.ts'
import { SocketHost } from './browser-hosts.ts'
import { HOST_CONNECTED, HOST_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from './protocol.ts'

export interface HostSocketData {
  hosts: BrowserHosts
  host?: SocketHost
  disconnect?: () => void
}

const HOST_TAKEN = 4409

function hostCredential(request: Request) {
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim())
  const token = offered.find((p) => p.startsWith(TOKEN_PROTOCOL_PREFIX))?.slice(TOKEN_PROTOCOL_PREFIX.length)
  if (!offered.includes(HOST_PROTOCOL) || !token) return null
  return new Request(request.url, { headers: { authorization: `Bearer ${token}` } })
}

export async function upgradeHost(
  request: Request,
  server: Server<HostSocketData>,
  hosts: BrowserHosts,
  launchToken: Authenticator | undefined,
) {
  const credential = hostCredential(request)
  const principal =
    credential && launchToken
      ? await launchToken.authenticate(credential, 'activity').catch(() => null)
      : null
  if (!principal) {
    return Response.json({ error: 'A browser host connects with the launch token' }, { status: 401 })
  }
  if (hosts.connected) {
    return Response.json(
      { error: 'A browser host is connected already; the engine takes one at a time' },
      { status: 409 },
    )
  }
  const upgraded = server.upgrade(request, {
    data: { hosts },
    headers: { 'sec-websocket-protocol': HOST_PROTOCOL },
  })
  // Bun: once server.upgrade has taken the request, fetch returns undefined rather than a Response
  if (upgraded) return undefined
  return Response.json({ error: 'A browser host connects over a WebSocket' }, { status: 400 })
}

export const hostSocketHandlers: WebSocketHandler<HostSocketData> = {
  open(ws: ServerWebSocket<HostSocketData>) {
    const host = new SocketHost((text) => ws.send(text))
    const disconnect = ws.data.hosts.connect(host)
    if (!disconnect) {
      ws.close(HOST_TAKEN, 'A browser host is connected already')
      return
    }
    ws.data.host = host
    ws.data.disconnect = disconnect
    ws.send(HOST_CONNECTED)
  },
  message(ws, message) {
    ws.data.host?.receive(String(message))
  },
  close(ws) {
    ws.data.disconnect?.()
    ws.data.host?.disconnected()
  },
}
