import type { FileAccess, NetworkAccess } from '../connector-side/session-start.ts'

export interface FileAccessArgs {
  auth: boolean
  secrets: string | undefined
  secretsKeyFile: string | undefined
  workspace: string[]
}

function desktopStart(args: FileAccessArgs) {
  if (args.auth) return false
  const keyOnStdin = args.secrets !== undefined && !args.secretsKeyFile
  const [firstWorkspace] = args.workspace
  const oneUnnamedWorkspace =
    args.workspace.length === 1 && firstWorkspace !== undefined && !firstWorkspace.includes('=')
  return keyOnStdin && oneUnnamedWorkspace
}

export function fileAccessDefault(args: FileAccessArgs): FileAccess {
  return desktopStart(args) ? 'process' : 'uploads'
}

export function parseFileAccess(value: string | undefined, args: FileAccessArgs): FileAccess {
  if (value === undefined) return fileAccessDefault(args)
  if (value === 'process' || value === 'uploads') return value
  throw new Error(
    `--file-access ${value}: give "process" (any file this process can read) or "uploads" (the workspace's uploads/ folder only)`,
  )
}

export const offersSignIns = (args: FileAccessArgs) => desktopStart(args)

export function parseNetworkAccess(value: string | undefined, args: FileAccessArgs): NetworkAccess {
  if (value === undefined) return desktopStart(args) ? 'private' : 'public'
  if (value === 'private' || value === 'public') return value
  throw new Error(
    `--network-access ${value}: give "private" (a host typed into a source's settings may be on this machine ` +
      'or the local network) or "public" (public hosts only)',
  )
}
