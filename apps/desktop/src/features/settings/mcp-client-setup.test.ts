import { expect, test } from 'bun:test'
import {
  clientSetups,
  localMcpEndpoint,
  servedMcpEndpoint,
  TOKEN_PLACEHOLDER,
  type StdioProxy,
} from '~/features/settings/mcp-client-setup'
import type { LocalMcpServerState } from '~/lib/desktop'

const proxy: StdioProxy = {
  command: '/Applications/Etlo.app/Contents/Resources/engine/etlo-engine',
  args: ['mcp-proxy'],
  env: { ETLO_MCP_URL: 'http://127.0.0.1:4324/mcp' },
  tokenVariable: 'ETLO_MCP_TOKEN',
}

test('a served engine over https offers its own origin and workspace path', () => {
  expect(servedMcpEndpoint('https://etlo.example.com/w/sales', true)).toEqual({
    url: 'https://etlo.example.com/w/sales/mcp',
    reach: 'https',
  })
  expect(servedMcpEndpoint('https://etlo.example.com', true).url).toBe('https://etlo.example.com/mcp')
})

test('plain http is told apart by where it reaches', () => {
  const reach = (url: string, secureCookies: boolean) => servedMcpEndpoint(url, secureCookies).reach
  expect(reach('http://192.168.1.20:4321', false)).toBe('unencrypted-network')
  expect(reach('http://192.168.1.20:4321', true)).toBe('refused-plain-http')
  expect(reach('http://studio.tail1234.ts.net:4321', true)).toBe('tailnet')
  expect(reach('http://100.101.102.103:4321', true)).toBe('tailnet')
  expect(reach('http://100.200.1.1:4321', true)).toBe('refused-plain-http')
  expect(reach('http://localhost:4321', true)).toBe('this-computer')
})

test('the desktop offers the loopback listener address, listening or not', () => {
  const state: LocalMcpServerState = { listener: { kind: 'off' }, port: 4324, stdioProxy: proxy }
  expect(localMcpEndpoint(state)).toEqual({ url: 'http://127.0.0.1:4324/mcp', reach: 'this-computer' })
  const listening: LocalMcpServerState = {
    ...state,
    port: 4399,
    listener: { kind: 'listening', url: 'http://127.0.0.1:4399/mcp' },
  }
  expect(localMcpEndpoint(listening).url).toBe('http://127.0.0.1:4399/mcp')
})

test('setups carry a placeholder until a new token is revealed, then the token itself', () => {
  const endpoint = { url: 'http://127.0.0.1:4324/mcp', reach: 'this-computer' } as const
  const placeholder = clientSetups(endpoint, { kind: 'placeholder' }, proxy)
  expect(placeholder.map((setup) => setup.client)).toEqual([
    'claude-code',
    'cursor',
    'claude-desktop',
    'codex',
    'antigravity',
  ])
  for (const setup of placeholder) expect(setup.text).toContain(TOKEN_PLACEHOLDER)

  const token = 'etlo_mcp_abc-DEF_123'
  const [code, cursor, desktop, codex, antigravity] = clientSetups(
    endpoint,
    { kind: 'revealed', token },
    proxy,
  )
  expect(code!.text).toBe(
    `claude mcp add --transport http --scope user etlo http://127.0.0.1:4324/mcp --header "Authorization: Bearer ${token}"`,
  )
  expect(JSON.parse(cursor!.text)).toEqual({
    mcpServers: { etlo: { url: endpoint.url, headers: { Authorization: `Bearer ${token}` } } },
  })
  expect(JSON.parse(desktop!.text)).toEqual({
    mcpServers: {
      etlo: {
        command: proxy.command,
        args: ['mcp-proxy'],
        env: { ETLO_MCP_URL: 'http://127.0.0.1:4324/mcp', ETLO_MCP_TOKEN: token },
      },
    },
  })
  expect(codex!.text).toBe(
    [
      '[mcp_servers.etlo]',
      'url = "http://127.0.0.1:4324/mcp"',
      '',
      '[mcp_servers.etlo.http_headers]',
      `Authorization = "Bearer ${token}"`,
    ].join('\n'),
  )
  expect(JSON.parse(antigravity!.text)).toEqual({
    mcpServers: { etlo: { serverUrl: endpoint.url, headers: { Authorization: `Bearer ${token}` } } },
  })
})

test('the Claude Desktop setup never puts the token in its arguments, and needs the desktop app', () => {
  const endpoint = { url: 'https://etlo.example.com/mcp', reach: 'https' } as const
  const [, , desktop] = clientSetups(endpoint, { kind: 'revealed', token: 'etlo_mcp_secret' }, proxy)
  const config = JSON.parse(desktop!.text) as { mcpServers: { etlo: { args: string[] } } }
  expect(config.mcpServers.etlo.args.join(' ')).not.toContain('etlo_mcp_secret')
  expect(clientSetups(endpoint, { kind: 'placeholder' }, undefined).map((setup) => setup.client)).toEqual([
    'claude-code',
    'cursor',
    'codex',
    'antigravity',
  ])
})
