import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { engineArguments, type SidecarMode } from './engine-args'
import {
  localMcpServerState,
  mcpPort,
  readLocalMcpServerPreference,
  withLocalMcpServer,
  writeLocalMcpServerPreference,
} from './local-mcp-server'
import { readSharingPreference, writeSharingPreference } from './sharing'

const LAN: SidecarMode = { shared: true, scope: 'lan', host: '0.0.0.0', port: 4323, origins: [] }
const TAILNET: SidecarMode = {
  shared: true,
  scope: 'tailnet',
  host: '100.101.102.103',
  port: 4323,
  origins: ['http://100.101.102.103:4323'],
}
const PROXY = { command: '/Applications/Etlo.app/Contents/Resources/engine/etlo-engine', args: ['mcp-proxy'] }
const ON = { enabled: true }

let savedPort: string | undefined

beforeEach(() => {
  savedPort = process.env.ETLO_MCP_PORT
  delete process.env.ETLO_MCP_PORT
})

afterEach(() => {
  if (savedPort === undefined) delete process.env.ETLO_MCP_PORT
  else process.env.ETLO_MCP_PORT = savedPort
})

describe('the local MCP server preference', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'etlo-local-mcp-'))
  })

  afterEach(() => {
    mock.restore()
    rmSync(dir, { recursive: true, force: true })
  })

  test('is off without a file, on after writing, off again after writing false', () => {
    const path = join(dir, 'mcp-server.json')
    expect(readLocalMcpServerPreference(path)).toEqual({ enabled: false })
    writeLocalMcpServerPreference(path, ON)
    expect(readLocalMcpServerPreference(path)).toEqual(ON)
    writeLocalMcpServerPreference(path, { enabled: false })
    expect(readLocalMcpServerPreference(path)).toEqual({ enabled: false })
  })

  test('is kept apart from sharing: turning either on or off leaves the other as it was', () => {
    const mcpFile = join(dir, 'mcp-server.json')
    const sharingFile = join(dir, 'sharing.json')
    writeLocalMcpServerPreference(mcpFile, ON)
    writeSharingPreference(sharingFile, { enabled: true, scope: 'lan' })
    writeSharingPreference(sharingFile, { enabled: false })
    expect(readLocalMcpServerPreference(mcpFile)).toEqual(ON)
    writeLocalMcpServerPreference(mcpFile, { enabled: false })
    expect(readSharingPreference(sharingFile)).toEqual({ enabled: false })
  })

  test('a damaged file means off', () => {
    const path = join(dir, 'mcp-server.json')
    const warn = spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(path, 'nope')
    expect(readLocalMcpServerPreference(path)).toEqual({ enabled: false })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Ignoring ${path}`))
    writeFileSync(path, JSON.stringify({ version: 2, enabled: true }))
    expect(readLocalMcpServerPreference(path)).toEqual({ enabled: false })
  })
})

describe('the local MCP server port', () => {
  test('is 4324 unless ETLO_MCP_PORT names another valid one', () => {
    expect(mcpPort()).toBe(4324)
    process.env.ETLO_MCP_PORT = '5000'
    expect(mcpPort()).toBe(5000)
    process.env.ETLO_MCP_PORT = '70000'
    expect(mcpPort()).toBe(4324)
  })

  test('stays the same address however sharing is turned', () => {
    const portOf = (mode: SidecarMode) => {
      const args = engineArguments({ workspace: '/ws', secrets: '/s', ui: undefined, dev: false }, mode)
      return args[args.indexOf('--mcp-port') + 1]
    }
    let mode = withLocalMcpServer({ shared: false }, ON)
    const ports = [portOf(mode)]
    for (const sharing of [LAN, TAILNET, { shared: false } as const]) {
      mode = withLocalMcpServer(sharing, { enabled: mode.mcpPort !== undefined })
      ports.push(portOf(mode))
    }
    expect(ports).toEqual(['4324', '4324', '4324', '4324'])
  })

  test('turning it off or on leaves sharing as it was', () => {
    expect(withLocalMcpServer({ ...LAN, mcpPort: 4324 }, { enabled: false })).toMatchObject({
      ...LAN,
      mcpPort: undefined,
    })
    expect(withLocalMcpServer(TAILNET, ON)).toEqual({ ...TAILNET, mcpPort: 4324 })
  })
})

describe("the local MCP server's state for Settings", () => {
  test('names the loopback URL the engine listens on and the stdio proxy command for Claude Desktop', () => {
    const engine = { url: 'http://127.0.0.1:50000', token: 't', mcp: { url: 'http://127.0.0.1:4324/mcp' } }
    expect(localMcpServerState({ shared: false, mcpPort: 4324 }, engine, PROXY)).toEqual({
      listener: { kind: 'listening', url: 'http://127.0.0.1:4324/mcp' },
      port: 4324,
      stdioProxy: {
        ...PROXY,
        env: { ETLO_MCP_URL: 'http://127.0.0.1:4324/mcp' },
        tokenVariable: 'ETLO_MCP_TOKEN',
      },
    })
  })

  test("carries the engine's port-conflict error instead of a URL", () => {
    const error = 'Port 4324 on 127.0.0.1 is already in use'
    const engine = { url: 'http://127.0.0.1:50000', token: 't', mcp: { error } }
    expect(localMcpServerState({ ...LAN, mcpPort: 4324 }, engine, PROXY)).toMatchObject({
      listener: { kind: 'not-listening', error },
    })
  })

  test('is off when the preference is off, and on but not listening while the engine is stopped', () => {
    const engine = { url: 'http://127.0.0.1:50000', token: 't' }
    expect(localMcpServerState({ shared: false }, engine, PROXY)).toMatchObject({
      listener: { kind: 'off' },
      port: 4324,
    })
    expect(localMcpServerState({ shared: false, mcpPort: 4324 }, undefined, PROXY).listener).toEqual({
      kind: 'not-listening',
      error: expect.stringContaining('The engine is not running'),
    })
  })
})
