import { UTC } from '@etlo/calendar'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { History } from '../workspace/history.ts'
import { Workspace } from '../workspace/workspace.ts'
import { FS_IN_THIS_THREAD } from './fs-in-this-thread.ts'

export interface DirSnapshot {
  dirs: string[]
  files: [string, Uint8Array][]
}

export interface CloneableDir {
  dirs: string[]
  files: [string, string][]
}

let seededGitTemplate: Promise<DirSnapshot> | undefined
let blankGitTemplate: Promise<DirSnapshot> | undefined

function leafDirectories(dirs: string[]): string[] {
  const sorted = [...dirs].sort((a, b) => b.length - a.length)
  const leaves: string[] = []
  for (const dir of sorted) {
    const prefix = `${dir}${sep}`
    if (!leaves.some((leaf) => leaf.startsWith(prefix))) leaves.push(dir)
  }
  return leaves
}

export async function indexDir(root: string): Promise<CloneableDir> {
  const dirs: string[] = []
  const files: [string, string][] = []
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const full = join(entry.parentPath, entry.name)
    const rel = relative(root, full)
    if (entry.isDirectory()) dirs.push(rel)
    else files.push([rel, full])
  }
  return { dirs: leafDirectories(dirs), files }
}

export async function cloneDir(root: string, source: CloneableDir) {
  await Promise.all(source.dirs.map((dir) => mkdir(join(root, dir), { recursive: true })))
  await Promise.all(
    source.files.map(([rel, src]) => copyFile(src, join(root, rel), constants.COPYFILE_FICLONE)),
  )
}

export async function snapshotDir(
  root: string,
  rel = '',
  dirs: string[] = [],
  files: [string, Uint8Array][] = [],
): Promise<DirSnapshot> {
  for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
    const next = rel ? join(rel, entry.name) : entry.name
    if (entry.isDirectory()) {
      dirs.push(next)
      await snapshotDir(root, next, dirs, files)
    } else if (entry.isFile()) {
      files.push([next, await readFile(join(root, next))])
    }
  }
  return { dirs: rel === '' ? leafDirectories(dirs) : dirs, files }
}

export async function stampSnapshot(root: string, snapshot: DirSnapshot) {
  await Promise.all(snapshot.dirs.map((dir) => mkdir(join(root, dir), { recursive: true })))
  await Promise.all(snapshot.files.map(([path, content]) => writeFile(join(root, path), content)))
}

async function buildTemplate(blank: boolean, cleanupDir: boolean): Promise<DirSnapshot> {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-git-template-'))
  try {
    const workspace = new Workspace(dir)
    if (blank) {
      await Promise.all(
        ['sources', 'models', 'metrics', 'dashboards', 'connectors', 'uploads'].map((sub) =>
          mkdir(join(dir, sub), { recursive: true }),
        ),
      )
      await workspace.saveProjectTimezone(UTC)
    } else {
      await workspace.init(UTC)
    }
    await new History(dir, FS_IN_THIS_THREAD).init()
    return await snapshotDir(dir)
  } finally {
    if (cleanupDir) await rm(dir, { recursive: true, force: true })
  }
}

function getTemplate(blank: boolean, cleanupDir: boolean) {
  if (blank) {
    blankGitTemplate ??= buildTemplate(true, cleanupDir)
    return blankGitTemplate
  }
  seededGitTemplate ??= buildTemplate(false, cleanupDir)
  return seededGitTemplate
}

export async function stampEmptyGitTemplate(root: string, cleanupDir: boolean, blank = false) {
  await stampSnapshot(root, await getTemplate(blank, cleanupDir))
}
