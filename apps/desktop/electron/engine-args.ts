import type { SharingScope } from './sharing'

type SharingMode =
  | { shared: false }
  | {
      shared: true
      scope: SharingScope
      host: string
      port: number
      origins: string[]
    }

export type SidecarMode = SharingMode & { mcpPort?: number }

export interface EngineLaunch {
  workspace: string
  secrets: string
  ui: string | undefined
  dev: boolean
}

export function engineArguments(launch: EngineLaunch, mode: SidecarMode) {
  // macOS: ps shows every process's argv to every local account, so no --token: the engine makes its own
  // and hands it back on its ready line.
  const args = ['--workspace', launch.workspace, '--exit-with-parent']
  args.push('--secrets', launch.secrets)
  if (mode.shared) {
    args.push('--host', mode.host, '--port', String(mode.port), '--auth')
    args.push('--auth-insecure-cookies', '--file-access', 'uploads', '--network-access', 'public')
    for (const origin of mode.origins) args.push('--origin', origin)
  } else {
    args.push('--port', '0', '--mcp-only-on-mcp-port')
  }
  if (mode.mcpPort !== undefined) args.push('--mcp-port', String(mode.mcpPort))
  if (launch.ui) args.push('--ui', launch.ui)
  if (launch.dev) args.push('--dev')
  return args
}
