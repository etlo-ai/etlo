import { describe, expect, test } from 'bun:test'
import { engineArguments, type EngineLaunch, type SidecarMode } from './engine-args'

const launch: EngineLaunch = {
  workspace: '/ws',
  secrets: '/data/secrets.enc',
  ui: '/app/ui',
  dev: false,
}

describe('engineArguments', () => {
  test('a local engine takes a random port and no accounts', () => {
    expect(engineArguments(launch, { shared: false })).toEqual([
      '--workspace',
      '/ws',
      '--exit-with-parent',
      '--secrets',
      '/data/secrets.enc',
      '--port',
      '0',
      '--mcp-only-on-mcp-port',
      '--ui',
      '/app/ui',
    ])
  })

  test('a tailnet share binds the Tailscale address with accounts, plain-HTTP cookies, uploads-only file access and public hosts only', () => {
    const args = engineArguments(launch, {
      shared: true,
      scope: 'tailnet',
      host: '100.101.102.103',
      port: 4323,
      origins: ['http://mac-mini.tail1234.ts.net:4323', 'http://100.101.102.103:4323'],
    })
    expect(args).toContain('--auth')
    expect(args).toContain('--auth-insecure-cookies')
    expect(args.slice(args.indexOf('--host'), args.indexOf('--host') + 4)).toEqual([
      '--host',
      '100.101.102.103',
      '--port',
      '4323',
    ])
    expect(args.slice(args.indexOf('--file-access'), args.indexOf('--file-access') + 2)).toEqual([
      '--file-access',
      'uploads',
    ])
    expect(args.slice(args.indexOf('--network-access'), args.indexOf('--network-access') + 2)).toEqual([
      '--network-access',
      'public',
    ])
    expect(args.filter((_arg, index) => args[index - 1] === '--origin')).toEqual([
      'http://mac-mini.tail1234.ts.net:4323',
      'http://100.101.102.103:4323',
    ])
  })

  test('a LAN share binds every interface', () => {
    const args = engineArguments(
      { ...launch, ui: undefined, dev: true },
      { shared: true, scope: 'lan', host: '0.0.0.0', port: 4323, origins: ['http://192.168.1.20:4323'] },
    )
    expect(args.slice(args.indexOf('--host'), args.indexOf('--host') + 2)).toEqual(['--host', '0.0.0.0'])
    expect(args).toContain('--auth-insecure-cookies')
    expect(args).not.toContain('--ui')
    expect(args.at(-1)).toBe('--dev')
  })

  test('the local MCP server takes its own port whether or not the engine is shared', () => {
    const lan: SidecarMode = { shared: true, scope: 'lan', host: '0.0.0.0', port: 4323, origins: [] }
    for (const mode of [{ shared: false }, lan] satisfies SidecarMode[]) {
      const args = engineArguments(launch, { ...mode, mcpPort: 4324 })
      expect(args.slice(args.indexOf('--mcp-port'), args.indexOf('--mcp-port') + 2)).toEqual([
        '--mcp-port',
        '4324',
      ])
    }
    expect(engineArguments(launch, lan)).not.toContain('--mcp-port')
  })

  test('only a shared engine answers the MCP server on its main port', () => {
    const lan: SidecarMode = { shared: true, scope: 'lan', host: '0.0.0.0', port: 4323, origins: [] }
    expect(engineArguments(launch, { shared: false })).toContain('--mcp-only-on-mcp-port')
    expect(engineArguments(launch, { shared: false, mcpPort: 4324 })).toContain('--mcp-only-on-mcp-port')
    expect(engineArguments(launch, lan)).not.toContain('--mcp-only-on-mcp-port')
  })
})
