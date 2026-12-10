import type { Subprocess } from 'bun'
import { type Dirent, lstatSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { isProcessAlive } from './process-utils'

const REMOVE_AS_OWNER = 'owned="$(dirname "$0")/$$-removing" && mv "$0" "$owned" && exec rm -rf "$owned"'

export const RUN_FOLDER_VARIABLE = 'ETLO_TEST_RUN_FOLDER'

export function runFoldersRoot(): string {
  return join(tmpdir(), `etlo-test-runs-${userInfo().uid}`)
}

const RUN_FOLDER_NAME = /^(\d+)-(?:removing|[A-Za-z0-9]{6})$/

export function removeInBackground(folder: string): Subprocess {
  return Bun.spawn(['sh', '-c', REMOVE_AS_OWNER, folder], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore'],
  })
}

function abandonedRunFolder(entry: Dirent): boolean {
  const owner = RUN_FOLDER_NAME.exec(entry.name)?.[1]
  return entry.isDirectory() && owner !== undefined && !isProcessAlive(Number(owner))
}

export function removeAbandonedRunFolders(root: string): Subprocess[] {
  let entries: Dirent[]
  try {
    if (lstatSync(root).isSymbolicLink()) return []
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  return entries.filter(abandonedRunFolder).map((entry) => removeInBackground(join(root, entry.name)))
}

export function startRunFolder(root: string): string {
  mkdirSync(root, { recursive: true })
  removeAbandonedRunFolders(root)
  return mkdtempSync(join(root, `${process.pid}-`))
}
