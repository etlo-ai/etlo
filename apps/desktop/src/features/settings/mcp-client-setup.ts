import type { LocalMcpServerState } from '~/lib/desktop'

type McpEndpointReach = 'this-computer' | 'tailnet' | 'https' | 'unencrypted-network' | 'refused-plain-http'

export interface McpEndpoint {
  url: string
  reach: McpEndpointReach
}

export type SetupToken = { kind: 'placeholder' } | { kind: 'revealed'; token: string }

export type StdioProxy = LocalMcpServerState['stdioProxy']

type McpClient = 'claude-code' | 'cursor' | 'claude-desktop' | 'codex' | 'antigravity'

type McpClientLogo = 'claude' | 'cursor' | 'openai' | 'antigravity'

type SetupLanguage = 'bash' | 'json' | 'toml'

export interface ClientSetup {
  client: McpClient
  label: string
  logo: McpClientLogo
  language: SetupLanguage
  where: string
  text: string
}

export const TOKEN_PLACEHOLDER = 'PASTE_YOUR_ACCESS_TOKEN'

const SERVER_NAME = 'etlo'

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

function inTailnetRange(hostname: string) {
  const octets = hostname.split('.').map(Number)
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) return false
  const [first, second] = octets
  return first === 100 && second !== undefined && second >= 64 && second <= 127
}

function plainHttpReach(hostname: string, secureCookies: boolean): McpEndpointReach {
  if (LOOPBACK_HOSTNAMES.has(hostname)) return 'this-computer'
  if (hostname.endsWith('.ts.net') || inTailnetRange(hostname)) return 'tailnet'
  return secureCookies ? 'refused-plain-http' : 'unencrypted-network'
}

export function servedMcpEndpoint(engineUrl: string, secureCookies: boolean): McpEndpoint {
  const engine = new URL(engineUrl)
  const url = `${engine.origin}${engine.pathname.replace(/\/$/, '')}/mcp`
  if (engine.protocol === 'https:') return { url, reach: 'https' }
  return { url, reach: plainHttpReach(engine.hostname, secureCookies) }
}

export function localMcpEndpoint(state: LocalMcpServerState): McpEndpoint {
  const { listener, port } = state
  const url = listener.kind === 'listening' ? listener.url : `http://127.0.0.1:${port}/mcp`
  return { url, reach: 'this-computer' }
}

const tokenText = (token: SetupToken) => (token.kind === 'revealed' ? token.token : TOKEN_PLACEHOLDER)

const json = (value: unknown) => JSON.stringify(value, null, 2)

const tomlString = (value: string) => JSON.stringify(value)

function claudeCode(url: string, token: string): ClientSetup {
  return {
    client: 'claude-code',
    label: 'Claude Code',
    logo: 'claude',
    language: 'bash',
    where: 'Run in a terminal.',
    text: `claude mcp add --transport http --scope user ${SERVER_NAME} ${url} --header "Authorization: Bearer ${token}"`,
  }
}

function cursor(url: string, token: string): ClientSetup {
  return {
    client: 'cursor',
    label: 'Cursor',
    logo: 'cursor',
    language: 'json',
    where: 'Add to ~/.cursor/mcp.json or .cursor/mcp.json.',
    text: json({ mcpServers: { [SERVER_NAME]: { url, headers: { Authorization: `Bearer ${token}` } } } }),
  }
}

function claudeDesktop(proxy: StdioProxy, token: string): ClientSetup {
  const env = { ...proxy.env, [proxy.tokenVariable]: token }
  return {
    client: 'claude-desktop',
    label: 'Claude Desktop',
    logo: 'claude',
    language: 'json',
    where:
      'Add to claude_desktop_config.json (Settings › Developer › Edit Config) and restart Claude Desktop.',
    text: json({ mcpServers: { [SERVER_NAME]: { command: proxy.command, args: proxy.args, env } } }),
  }
}

function codex(url: string, token: string): ClientSetup {
  return {
    client: 'codex',
    label: 'Codex',
    logo: 'openai',
    language: 'toml',
    where: 'Add to ~/.codex/config.toml.',
    text: [
      `[mcp_servers.${SERVER_NAME}]`,
      `url = ${tomlString(url)}`,
      '',
      `[mcp_servers.${SERVER_NAME}.http_headers]`,
      `Authorization = ${tomlString(`Bearer ${token}`)}`,
    ].join('\n'),
  }
}

function antigravity(url: string, token: string): ClientSetup {
  return {
    client: 'antigravity',
    label: 'Antigravity',
    logo: 'antigravity',
    language: 'json',
    where: 'Add to ~/.gemini/config/mcp_config.json or .agents/mcp_config.json.',
    text: json({
      mcpServers: { [SERVER_NAME]: { serverUrl: url, headers: { Authorization: `Bearer ${token}` } } },
    }),
  }
}

export function clientSetups(
  endpoint: McpEndpoint,
  token: SetupToken,
  stdioProxy: StdioProxy | undefined,
): ClientSetup[] {
  const text = tokenText(token)
  return [
    claudeCode(endpoint.url, text),
    cursor(endpoint.url, text),
    ...(stdioProxy ? [claudeDesktop(stdioProxy, text)] : []),
    codex(endpoint.url, text),
    antigravity(endpoint.url, text),
  ]
}
