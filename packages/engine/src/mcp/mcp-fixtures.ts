import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Accounts } from '../auth/accounts.ts'
import type { Engine } from '../engine.ts'
import { serveMcpServer } from '../http/server.ts'
import { onCleanup, owner } from '../testing/harness.ts'

export const RAW_TOKEN = /^etlo_mcp_[A-Za-z0-9_-]{43}$/

export async function mcpClient(url: URL, token: string, headers: Record<string, string> = {}) {
  const client = new Client({ name: 'outside-client', version: '1.0.0' })
  const requestInit = { headers: { authorization: `Bearer ${token}`, ...headers } }
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit }))
  onCleanup(() => client.close())
  return client
}

export function outputOf(result: Awaited<ReturnType<Client['callTool']>>) {
  const [content] = result.content as { type: string; text: string }[]
  if (!content) throw new Error(`The tool answered no content: ${JSON.stringify(result)}`)
  return content.text
}

export function jsonOutputOf(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  if (result.isError) throw new Error(`The tool failed: ${outputOf(result)}`)
  return JSON.parse(outputOf(result))
}

export async function localAccessToken(engine: Engine, name = 'Claude Code') {
  return engine.createAccessToken(owner, name, 'local')
}

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
})

export function initializeRequest(url: string, headers: Record<string, string>) {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: INITIALIZE,
  })
}

export async function initializeStatus(url: string, headers: Record<string, string>) {
  const response = await fetch(initializeRequest(url, headers))
  await response.body?.cancel()
  return response.status
}

export function serveTestMcpListener(engine: Engine, port = 0, accounts?: Accounts) {
  const listener = serveMcpServer(
    { engines: new Map([['local', engine]]), defaultId: 'local' },
    { port, accounts },
  )
  onCleanup(() => listener.stop(true))
  return listener
}
