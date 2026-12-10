import { expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'

const MAIN = join(import.meta.dir, 'main.ts')

function nonLoopbackAddress() {
  const addresses = Object.values(networkInterfaces()).flatMap((entries) => entries ?? [])
  return addresses.find((entry) => entry.family === 'IPv4' && !entry.internal)?.address
}

async function spawnEngine(args: string[], env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-engine-process-'))
  const workspace = ['--workspace', join(dir, 'workspace'), '--secrets-key-file', join(dir, 'secrets.key')]
  const child = Bun.spawn([process.execPath, MAIN, ...workspace, '--exit-with-parent', ...args], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ...env },
  })
  const stop = async () => {
    child.kill()
    await child.exited.catch(() => {})
    if (!process.env.ETLO_TEST_RUN_FOLDER) await rm(dir, { recursive: true, force: true })
  }
  return { dir, child, stop }
}

async function startEngine(args: string[]): Promise<Ready & { stop: () => Promise<void> }> {
  const { child, stop } = await spawnEngine(args)
  try {
    const reader = child.stdout.getReader()
    let text = ''
    while (!text.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) {
        throw new Error(`The engine exited before it was ready: ${await new Response(child.stderr).text()}`)
      }
      text += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    const line = text.split('\n')[0]!
    expect(line).toStartWith('ETLO_READY ')
    return { ...(JSON.parse(line.slice('ETLO_READY '.length)) as Ready), stop }
  } catch (error) {
    await stop()
    throw error
  }
}

interface Ready {
  url: string
  token: string
  mcp?: { url: string } | { error: string }
}

async function refusedStart(env: Record<string, string>) {
  const { dir, child, stop } = await spawnEngine([], env)
  try {
    const code = await child.exited
    return { code, stderr: await new Response(child.stderr).text(), left: await readdir(dir) }
  } finally {
    await stop()
  }
}

const overview = (base: string, token: string) =>
  fetch(`${base}/api/overview`, { headers: { Authorization: `Bearer ${token}` } })

const PROCESS_TIMEOUT_MS = 20_000

test.concurrent(
  'without --token or --mcp-port the engine makes its own token and names no MCP listener',
  async () => {
    const { url, token, mcp, stop } = await startEngine(['--port', '0'])
    try {
      expect(token).toMatch(/^[0-9a-f-]{36}$/)
      expect(mcp).toBeUndefined()
      expect((await overview(url, token)).status).toBe(200)
      expect((await overview(url, 'not-the-token')).status).toBe(401)
    } finally {
      await stop()
    }
  },
  PROCESS_TIMEOUT_MS,
)

test.concurrent('a bad ETLO_LOG_LEVEL stops the engine before it makes a key or opens a workspace', async () => {
  const { code, stderr, left } = await refusedStart({ ETLO_LOG_LEVEL: 'chatty' })
  expect(code).not.toBe(0)
  expect(stderr).toContain('ETLO_LOG_LEVEL is "chatty"; set it to one of debug, info, warn, error')
  expect(left).toEqual([])
})

test.concurrent('a bad ETLO_MAX_SYNCS stops the engine before it makes a key or opens a workspace', async () => {
  const { code, stderr, left } = await refusedStart({ ETLO_MAX_SYNCS: '0' })
  expect(code).not.toBe(0)
  expect(stderr).toContain('ETLO_MAX_SYNCS is "0": set it to how many syncs may run at once')
  expect(left).toEqual([])
})

const address = nonLoopbackAddress()

async function startWithLoopback(host: string) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const ready = await startEngine(['--host', host, '--port', '0'])
    if (new URL(ready.url).hostname === '127.0.0.1') return ready
    await ready.stop()
  }
  throw new Error(`Three engines bound to ${host} never listened on loopback`)
}

test.concurrent.skipIf(!address)(
  'an engine bound to one address also listens on loopback, which the ready line names',
  async () => {
    const { url, token, stop } = await startWithLoopback(address!)
    try {
      const { port } = new URL(url)
      expect((await overview(url, token)).status).toBe(200)
      expect((await overview(`http://${address}:${port}`, token)).status).toBe(200)
    } finally {
      await stop()
    }
  },
  PROCESS_TIMEOUT_MS,
)

async function freePort() {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { port } = probe
  await probe.stop(true)
  return port!
}

async function accessToken(base: string, launchToken: string) {
  const response = await fetch(`${base}/api/access-tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${launchToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Claude Desktop' }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { token: string }).token
}

const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
})

async function initializeStatus(url: string, token: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: INITIALIZE,
  })
  await response.body?.cancel()
  return response.status
}

test.concurrent(
  '--mcp-port binds the MCP server on that loopback port and names it on the ready line',
  async () => {
    const port = await freePort()
    const { url, token, mcp, stop } = await startEngine(['--port', '0', '--mcp-port', String(port)])
    try {
      expect(mcp).toEqual({ url: `http://127.0.0.1:${port}/mcp` })
      const access = await accessToken(url, token)
      expect(await initializeStatus(`http://127.0.0.1:${port}/mcp`, access)).toBe(200)
      expect((await overview(`http://127.0.0.1:${port}`, token)).status).toBe(404)
    } finally {
      await stop()
    }
  },
  PROCESS_TIMEOUT_MS,
)

test.concurrent(
  'a taken --mcp-port is named on the ready line and the engine serves the app anyway',
  async () => {
    const holder = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('someone else') })
    try {
      const { url, token, mcp, stop } = await startEngine(['--port', '0', '--mcp-port', String(holder.port)])
      try {
        expect(mcp).toEqual({
          error: expect.stringContaining(`Port ${holder.port} on 127.0.0.1 is already in use`),
        })
        expect((mcp as { error: string }).error).toContain('ETLO_MCP_PORT')
        expect((await overview(url, token)).status).toBe(200)
      } finally {
        await stop()
      }
    } finally {
      await holder.stop(true)
    }
  },
  PROCESS_TIMEOUT_MS,
)

test.concurrent(
  '--mcp-only-on-mcp-port keeps the MCP server off the main listener',
  async () => {
    const port = await freePort()
    const args = ['--port', '0', '--mcp-port', String(port), '--mcp-only-on-mcp-port']
    const { url, token, stop } = await startEngine(args)
    try {
      const access = await accessToken(url, token)
      expect(await initializeStatus(`${url}/mcp`, access)).toBe(404)
      expect(await initializeStatus(`http://127.0.0.1:${port}/mcp`, access)).toBe(200)
    } finally {
      await stop()
    }
  },
  PROCESS_TIMEOUT_MS,
)
