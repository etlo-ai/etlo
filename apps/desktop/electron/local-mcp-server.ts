import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import type { SidecarMode } from './engine-args'
import type { EngineInfo } from './sidecar'

export interface LocalMcpServerPreference {
  enabled: boolean
}

interface LocalMcpServerFile {
  version: 1
  enabled: boolean
}

export interface StdioProxyCommand {
  command: string
  args: string[]
  env: Record<string, string>
  tokenVariable: 'ETLO_MCP_TOKEN'
}

type LocalMcpServerListener =
  | { kind: 'off' }
  | { kind: 'listening'; url: string }
  | { kind: 'not-listening'; error: string }

export interface LocalMcpServerState {
  listener: LocalMcpServerListener
  port: number
  stdioProxy: StdioProxyCommand
}

export function mcpPort() {
  const fromEnv = Number(process.env.ETLO_MCP_PORT)
  return Number.isInteger(fromEnv) && fromEnv > 0 && fromEnv < 65536 ? fromEnv : 4324
}

export function readLocalMcpServerPreference(path: string): LocalMcpServerPreference {
  if (!existsSync(path)) return { enabled: false }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LocalMcpServerFile>
    return { enabled: parsed.version === 1 && parsed.enabled === true }
  } catch (error) {
    console.error(`Ignoring ${path} (${(error as Error).message}); the local MCP server stays off.`)
    return { enabled: false }
  }
}

export function writeLocalMcpServerPreference(path: string, preference: LocalMcpServerPreference) {
  const file: LocalMcpServerFile = { version: 1, enabled: preference.enabled }
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, JSON.stringify(file))
  renameSync(temp, path)
}

export function withLocalMcpServer(mode: SidecarMode, preference: LocalMcpServerPreference): SidecarMode {
  return { ...mode, mcpPort: preference.enabled ? mcpPort() : undefined }
}

const ENGINE_NOT_RUNNING =
  'The engine is not running, so neither is its MCP server. Start it again from the dialog, or turn this off.'

function listenerOf(mode: SidecarMode, engine: EngineInfo | undefined): LocalMcpServerListener {
  if (mode.mcpPort === undefined) return { kind: 'off' }
  const listening = engine?.mcp
  if (!listening) return { kind: 'not-listening', error: ENGINE_NOT_RUNNING }
  return 'url' in listening
    ? { kind: 'listening', url: listening.url }
    : { kind: 'not-listening', ...listening }
}

export function localMcpServerState(
  mode: SidecarMode,
  engine: EngineInfo | undefined,
  stdioProxy: Pick<StdioProxyCommand, 'command' | 'args'>,
): LocalMcpServerState {
  const port = mode.mcpPort ?? mcpPort()
  const listener = listenerOf(mode, engine)
  const url = listener.kind === 'listening' ? listener.url : `http://127.0.0.1:${port}/mcp`
  return {
    listener,
    port,
    stdioProxy: { ...stdioProxy, env: { ETLO_MCP_URL: url }, tokenVariable: 'ETLO_MCP_TOKEN' },
  }
}
