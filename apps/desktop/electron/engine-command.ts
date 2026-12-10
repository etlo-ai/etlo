import { app } from 'electron'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { engineArguments, type SidecarMode } from './engine-args'
import { resolvedEngineLimitsEnv, type EngineLimitsPreference } from './engine-limits'
import { secretsKey, secretsPath } from './secrets-key'
import type { EngineCommand } from './sidecar'

interface EngineCommandOptions {
  workspace: string
  ui: string | undefined
  dev: boolean
  limits: () => EngineLimitsPreference
}

const here = dirname(fileURLToPath(import.meta.url))

// macOS: an app opened from the Dock, Claude Desktop among them, gets a PATH without bun, so dev names BUN_PATH.
function engineExecutable(args: string[]) {
  if (app.isPackaged) return { command: join(process.resourcesPath, 'engine', 'etlo-engine'), args }
  const main = join(here, '../../../packages/engine/src/startup/main.ts')
  return { command: process.env.BUN_PATH ?? 'bun', args: [main, ...args] }
}

export function engineCommand({ workspace, ui, dev, limits }: EngineCommandOptions) {
  return async (mode: SidecarMode): Promise<EngineCommand> => {
    const key = await secretsKey()
    const { command, args } = engineExecutable(
      engineArguments({ workspace, secrets: secretsPath(), ui, dev }, mode),
    )
    // Bun: the compiled engine resolves DuckDB's native binding from ./node_modules.
    const cwd = app.isPackaged ? dirname(command) : undefined
    return { command, args, cwd, env: resolvedEngineLimitsEnv(limits()), secretsKey: key }
  }
}

export function stdioProxyCommand() {
  return engineExecutable(['mcp-proxy'])
}
