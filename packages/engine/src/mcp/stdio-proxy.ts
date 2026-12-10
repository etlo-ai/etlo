import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ACCESS_TOKEN_PREFIX, errorMessage, redact } from '@etlo/connector-sdk'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { type CallToolResult, Server, type Tool as McpTool } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import manifest from '../../package.json' with { type: 'json' }
import { mcpServerToolListing } from './tools.ts'

const DEFAULT_MCP_PORT = 4324
const TOKEN_VARIABLE = 'ETLO_MCP_TOKEN'
const TOKEN_FILE_VARIABLE = 'ETLO_MCP_TOKEN_FILE'
const INSTRUCTIONS_WAIT_MS = 2_000
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

class TokenInArguments extends Error {
  constructor() {
    super(
      `The Etlo stdio proxy refuses an access token in its arguments, where every process on this machine can read it. Put it in the ${TOKEN_VARIABLE} environment variable or in an owner-only file named by ${TOKEN_FILE_VARIABLE}, and revoke the token you passed in Etlo.`,
    )
  }
}

type Credential = { kind: 'token'; token: string } | { kind: 'unusable'; problem: string }

export interface StdioProxySettings {
  url: URL
  credential: Credential
}

type Env = Record<string, string | undefined>

function refuseTokenInArguments(args: string[]) {
  for (const arg of args) {
    if (arg.includes(ACCESS_TOKEN_PREFIX)) throw new TokenInArguments()
    if (arg === '--token' || arg.startsWith('--token=')) throw new TokenInArguments()
  }
}

function defaultUrl(env: Env) {
  const port = Number(env.ETLO_MCP_PORT)
  const valid = Number.isInteger(port) && port > 0 && port < 65536
  return `http://127.0.0.1:${valid ? port : DEFAULT_MCP_PORT}/mcp`
}

function parseUrl(value: string) {
  if (!URL.canParse(value)) throw new Error(`The MCP server URL "${value}" is not a URL`)
  const url = new URL(value)
  const plainHttpElsewhere = url.protocol === 'http:' && !LOOPBACK_HOSTNAMES.has(url.hostname)
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || plainHttpElsewhere) {
    throw new Error(
      `The stdio proxy sends the access token only over https, or plain http to this machine; ${url.origin} is neither`,
    )
  }
  return url
}

const unusable = (problem: string): Credential => ({ kind: 'unusable', problem })

function readTokenFile(path: string): Credential {
  try {
    const stat = statSync(path)
    const ownerOnly = (stat.mode & 0o077) === 0 && stat.uid === process.getuid?.()
    if (process.platform !== 'win32' && !ownerOnly) {
      return unusable(
        `The access token file ${path} can be read by other accounts on this machine, so the proxy does not use it. Make it yours alone with chmod 600 "${path}", then ask again.`,
      )
    }
    const token = readFileSync(path, 'utf8').trim()
    return token ? { kind: 'token', token } : unusable(`The access token file ${path} is empty.`)
  } catch (error) {
    return unusable(`The access token file ${path} could not be read: ${errorMessage(error)}`)
  }
}

export function stdioProxySettings(args: string[], env: Env): StdioProxySettings {
  refuseTokenInArguments(args)
  const { values } = parseArgs({
    args,
    options: { url: { type: 'string' }, 'token-file': { type: 'string' } },
  })
  const url = parseUrl(values.url ?? env.ETLO_MCP_URL ?? defaultUrl(env))
  const token = env[TOKEN_VARIABLE]?.trim()
  if (token) return { url, credential: { kind: 'token', token } }
  const file = values['token-file'] ?? env[TOKEN_FILE_VARIABLE]
  if (file) return { url, credential: readTokenFile(file) }
  const missing = `No access token: create one in Etlo under Settings › Workspace › MCP server and put it in the ${TOKEN_VARIABLE} environment variable of this MCP server's configuration.`
  return { url, credential: unusable(missing) }
}

const textResult = (text: string): CallToolResult => ({ content: [{ type: 'text', text }], isError: true })

function causes(error: unknown) {
  const chain: unknown[] = []
  for (let at = error; at !== undefined && chain.length < 5; at = (at as { cause?: unknown }).cause) {
    chain.push(at)
  }
  return chain
}

// Bun: a refused connection is a TypeError with code ConnectionRefused; Node's undici says ECONNREFUSED in a cause.
const UNREACHABLE =
  /ConnectionRefused|ECONNREFUSED|ECONNRESET|ConnectionClosed|Unable to connect|socket connection was closed/i

function unreachable(error: unknown) {
  return causes(error).some((at) => {
    const { code, message } = (at ?? {}) as { code?: unknown; message?: unknown }
    return UNREACHABLE.test(String(code)) || UNREACHABLE.test(String(message))
  })
}

function refusedToken(error: unknown) {
  return causes(error).some((at) =>
    /\b401\b|unauthori[sz]ed/i.test(String((at as { message?: unknown })?.message)),
  )
}

type ToolCall = { name: string; arguments?: Record<string, unknown> }

interface Forwarding {
  instructions(): Promise<string | undefined>
  tools(): Promise<McpTool[]>
  callTool(params: ToolCall): Promise<CallToolResult>
}

class WithoutToken implements Forwarding {
  constructor(private readonly problem: string) {}

  async instructions() {
    return undefined
  }

  async tools() {
    return mcpServerToolListing()
  }

  async callTool() {
    return textResult(this.problem)
  }
}

class Upstream implements Forwarding {
  private client: Promise<Client> | undefined

  constructor(
    private readonly url: URL,
    private readonly token: string,
  ) {}

  async instructions() {
    const wait = new Promise<undefined>((resolve) => setTimeout(resolve, INSTRUCTIONS_WAIT_MS).unref())
    const connected = this.connected().then(
      (client) => client.getInstructions(),
      () => undefined,
    )
    return Promise.race([connected, wait])
  }

  async tools() {
    try {
      return await this.use(async (client) => (await client.listTools()).tools)
    } catch {
      return mcpServerToolListing()
    }
  }

  async callTool(params: ToolCall) {
    try {
      return (await this.use((client) => client.callTool(params))) as CallToolResult
    } catch (error) {
      return textResult(this.explain(error))
    }
  }

  private explain(error: unknown) {
    const { url } = this
    if (unreachable(error)) {
      return `Open Etlo to query your workspace: nothing answers at ${url.href}. Start the Etlo app and turn its MCP server on under Settings › Workspace › MCP server, then ask again.`
    }
    if (refusedToken(error)) {
      return `Etlo refused the access token: it is unknown or was revoked. Create a new one in Etlo under Settings › Workspace › MCP server and put it in ${TOKEN_VARIABLE}.`
    }
    return `Etlo's MCP server at ${url.href} could not answer: ${redact(errorMessage(error), {})}`
  }

  private async use<T>(work: (client: Client) => Promise<T>) {
    const client = await this.connected()
    try {
      return await work(client)
    } catch (error) {
      // MCP: the server is stateless, so after a restart of Etlo the next call connects afresh.
      this.drop(client)
      throw error
    }
  }

  private connected() {
    this.client ??= this.connect().catch((error: unknown) => {
      this.client = undefined
      throw error
    })
    return this.client
  }

  private async connect() {
    const client = new Client({ name: 'etlo-stdio-proxy', version: manifest.version })
    const requestInit = { headers: { authorization: `Bearer ${this.token}` } }
    try {
      await client.connect(new StreamableHTTPClientTransport(this.url, { requestInit }))
    } catch (error) {
      void client.close().catch(() => {})
      throw error
    }
    return client
  }

  private drop(client: Client) {
    void this.client?.then((current) => {
      if (current !== client) return
      this.client = undefined
      void client.close().catch(() => {})
    })
  }
}

const OFFLINE_INSTRUCTIONS =
  "You are connected to an Etlo workspace's read-only MCP server through Etlo's stdio proxy. Etlo is not running right now, so tool calls answer with a prompt to open it; once the user opens Etlo, the same tools answer with the workspace's data."

export async function runStdioProxy({ url, credential }: StdioProxySettings) {
  const upstream: Forwarding =
    credential.kind === 'token' ? new Upstream(url, credential.token) : new WithoutToken(credential.problem)
  const instructions = (await upstream.instructions()) ?? OFFLINE_INSTRUCTIONS
  const server = new Server(
    { name: 'etlo', version: manifest.version },
    { capabilities: { tools: {} }, instructions },
  )
  server.setRequestHandler('tools/list', async () => ({ tools: await upstream.tools() }))
  server.setRequestHandler('tools/call', async (request) =>
    server.projectCallToolResult(await upstream.callTool(request.params), undefined),
  )
  const closed = new Promise<void>((resolve) => process.stdin.once('end', resolve))
  await server.connect(new StdioServerTransport())
  await closed
  await server.close()
}
