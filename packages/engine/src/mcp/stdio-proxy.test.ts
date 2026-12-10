import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { localAccessToken, outputOf, serveTestMcpListener } from './mcp-fixtures.ts'
import { mcpServerToolListing } from './tools.ts'
import { cleanup, onCleanup, openTestEngine } from '../testing/harness.ts'

afterEach(cleanup)

const MAIN = join(import.meta.dir, '../startup/main.ts')
const PROXY_ENTRY = join(import.meta.dir, '../startup/mcp-proxy.ts')
const OPEN_ETLO = 'Open Etlo to query your workspace'

async function freePort() {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { port } = probe
  await probe.stop(true)
  return port!
}

function proxyEnv(env: Record<string, string>) {
  const inherited = { ...process.env } as Record<string, string>
  for (const name of ['ETLO_MCP_TOKEN', 'ETLO_MCP_TOKEN_FILE', 'ETLO_MCP_URL', 'ETLO_MCP_PORT']) {
    delete inherited[name]
  }
  return { ...inherited, ...env }
}

async function proxyClient(env: Record<string, string>, args: string[] = []) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MAIN, 'mcp-proxy', ...args],
    env: proxyEnv(env),
    stderr: 'pipe',
  })
  const client = new Client({ name: 'claude-desktop', version: '1.0.0' })
  await client.connect(transport)
  onCleanup(() => client.close())
  return client
}

async function tokenFolder() {
  const folder = await mkdtemp(join(tmpdir(), 'etlo-mcp-token-'))
  onCleanup(() => rm(folder, { recursive: true, force: true }))
  return folder
}

const urlOf = (port: number) => `http://127.0.0.1:${port}/mcp`

const WORKSPACE_CONTEXT = { name: 'get_workspace_context', arguments: {} }

describe('the stdio proxy, while Etlo is closed', () => {
  test('completes initialize, lists the tools, and answers a call with a prompt to open Etlo', async () => {
    const port = await freePort()
    const client = await proxyClient({
      ETLO_MCP_URL: urlOf(port),
      ETLO_MCP_TOKEN: 'etlo_mcp_not-checked-offline',
    })

    expect(client.getServerVersion()?.name).toBe('etlo')
    expect(client.getInstructions()).toContain('Etlo is not running')
    const listed = (await client.listTools()).tools.map((tool) => tool.name)
    expect(listed).toEqual(mcpServerToolListing().map((tool) => tool.name))
    const called = await client.callTool(WORKSPACE_CONTEXT)
    expect(called.isError).toBe(true)
    expect(outputOf(called)).toContain(OPEN_ETLO)
  })

  test('writes nothing to stdout but JSON-RPC frames', async () => {
    const port = await freePort()
    const child = Bun.spawn([process.execPath, MAIN, 'mcp-proxy'], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: proxyEnv({ ETLO_MCP_URL: urlOf(port), ETLO_MCP_TOKEN: 'etlo_mcp_not-checked-offline' }),
    })
    onCleanup(() => child.kill())
    const frames = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: initializeParams() },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: WORKSPACE_CONTEXT },
    ]
    void child.stdin.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(''))
    await child.stdin.flush()

    const lines = await linesUntilAnswered(child.stdout, 2)
    await child.stdin.end()
    await child.exited

    const parsed = lines.map((line) => JSON.parse(line) as { jsonrpc: string; id?: number })
    expect(parsed.every((frame) => frame.jsonrpc === '2.0')).toBe(true)
    expect(parsed.map((frame) => frame.id).filter((id) => id !== undefined)).toEqual([1, 2])
    expect(JSON.stringify(parsed.at(-1))).toContain(OPEN_ETLO)
  })
})

describe('the stdio proxy, while Etlo is open', () => {
  test('proxies initialize instructions and tool calls to the loopback MCP server', async () => {
    const engine = await openTestEngine({ blank: true })
    const { token } = await localAccessToken(engine)
    const listener = serveTestMcpListener(engine)
    const client = await proxyClient({ ETLO_MCP_URL: urlOf(listener.port!), ETLO_MCP_TOKEN: token })

    expect(client.getInstructions()).toContain('Project timezone')
    const called = await client.callTool(WORKSPACE_CONTEXT)
    expect(called.isError).toBeFalsy()
    expect(JSON.parse(outputOf(called))).toMatchObject({ timezone: expect.any(String) })
  })

  test('works once Etlo opens and again after it restarts, without restarting the proxy', async () => {
    const engine = await openTestEngine({ blank: true })
    const { token } = await localAccessToken(engine)
    const port = await freePort()
    const client = await proxyClient({ ETLO_MCP_URL: urlOf(port), ETLO_MCP_TOKEN: token })

    expect(outputOf(await client.callTool(WORKSPACE_CONTEXT))).toContain(OPEN_ETLO)
    const first = serveTestMcpListener(engine, port)
    expect((await client.callTool(WORKSPACE_CONTEXT)).isError).toBeFalsy()
    await first.stop(true)
    const restarted = serveTestMcpListener(engine, port)
    expect((await client.callTool(WORKSPACE_CONTEXT)).isError).toBeFalsy()
    await restarted.stop(true)
    expect(outputOf(await client.callTool(WORKSPACE_CONTEXT))).toContain(OPEN_ETLO)
    serveTestMcpListener(engine, port)
    expect((await client.callTool(WORKSPACE_CONTEXT)).isError).toBeFalsy()
  })

  test('says so when Etlo refuses the access token', async () => {
    const engine = await openTestEngine({ blank: true })
    const listener = serveTestMcpListener(engine)
    const madeUp = `etlo_mcp_${Buffer.alloc(32, 7).toString('base64url')}`
    const client = await proxyClient({ ETLO_MCP_URL: urlOf(listener.port!), ETLO_MCP_TOKEN: madeUp })

    const called = await client.callTool(WORKSPACE_CONTEXT)
    expect(called.isError).toBe(true)
    expect(outputOf(called)).toContain('refused the access token')
    expect(outputOf(called)).not.toContain(madeUp)
  })
})

describe("the stdio proxy's access token", () => {
  test('is read from an owner-only file named by ETLO_MCP_TOKEN_FILE', async () => {
    const engine = await openTestEngine({ blank: true })
    const { token } = await localAccessToken(engine)
    const listener = serveTestMcpListener(engine)
    const file = join(await tokenFolder(), 'token')
    await writeFile(file, `${token}\n`, { mode: 0o600 })
    const client = await proxyClient({ ETLO_MCP_URL: urlOf(listener.port!), ETLO_MCP_TOKEN_FILE: file })

    expect((await client.callTool(WORKSPACE_CONTEXT)).isError).toBeFalsy()
  })

  test.skipIf(process.platform === 'win32')(
    'is not read from a file other accounts can read, and the call says how to fix it',
    async () => {
      const engine = await openTestEngine({ blank: true })
      const { token } = await localAccessToken(engine)
      const listener = serveTestMcpListener(engine)
      const file = join(await tokenFolder(), 'token')
      await writeFile(file, token)
      await chmod(file, 0o644)
      const client = await proxyClient({ ETLO_MCP_URL: urlOf(listener.port!), ETLO_MCP_TOKEN_FILE: file })

      const called = await client.callTool(WORKSPACE_CONTEXT)
      expect(called.isError).toBe(true)
      expect(outputOf(called)).toContain('chmod 600')
    },
  )

  test('missing makes every call say where to put one', async () => {
    const client = await proxyClient({ ETLO_MCP_URL: urlOf(await freePort()) })
    const called = await client.callTool(WORKSPACE_CONTEXT)
    expect(called.isError).toBe(true)
    expect(outputOf(called)).toContain('ETLO_MCP_TOKEN')
  })

  test('in argv is refused before anything starts', async () => {
    const token = `etlo_mcp_${Buffer.alloc(32, 7).toString('base64url')}`
    for (const args of [
      ['--token', token],
      [`--token=${token}`],
      [token],
      ['--url', `http://127.0.0.1:1/mcp?${token}`],
    ]) {
      const child = Bun.spawn([process.execPath, MAIN, 'mcp-proxy', ...args], {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: proxyEnv({}),
      })
      onCleanup(() => child.kill())
      expect({ args, code: await child.exited }).toEqual({ args, code: 2 })
      expect(await new Response(child.stdout).text()).toBe('')
      const stderr = await new Response(child.stderr).text()
      expect(stderr).toContain('ETLO_MCP_TOKEN')
      expect(stderr).not.toContain(token)
    }
  })
})

test('the stdio proxy imports neither DuckDB nor SQLite nor the engine', async () => {
  const built = await Bun.build({ entrypoints: [PROXY_ENTRY], target: 'bun', metafile: true })
  const inputs = Object.keys(built.metafile!.inputs)
  expect(inputs.length).toBeGreaterThan(0)
  const opensStorage = inputs.filter(
    (path) =>
      /duckdb|sqlite|better-auth/i.test(path) ||
      /packages\/engine\/src\/(db|workspace|sync|warehouse)\//.test(path) ||
      path.endsWith('/engine.ts'),
  )
  expect(opensStorage).toEqual([])
})

function initializeParams() {
  return { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } }
}

async function linesUntilAnswered(stdout: ReadableStream<Uint8Array>, answers: number) {
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const complete = () => text.split('\n').filter((line) => line.includes('"id"')).length >= answers
  while (!complete()) {
    const { value, done } = await reader.read()
    if (done) break
    text += decoder.decode(value)
  }
  reader.releaseLock()
  return text.split('\n').filter((line) => line.length > 0)
}
