import type { PromiseFsClient, StatusRow } from 'isomorphic-git'
import { AsyncLocalStorage } from 'node:async_hooks'

type GitModule = typeof import('isomorphic-git').default
let gitModule: Promise<GitModule> | null = null
const loadGit = () => (gitModule ??= import('isomorphic-git').then((mod) => mod.default))
import fs from 'node:fs'
import { lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type { Principal } from '../auth/principal.ts'
import { UTC } from '@etlo/calendar'
import { PROJECT_CONTEXT_FILE } from './project-context.ts'
import { PROJECT_FILE, projectFileWithTimezone } from './project-file.ts'

const TRACKED = ['sources', 'models', 'metrics', 'dashboards', 'connectors']
const TRACKED_FILES = ['.gitignore', PROJECT_FILE, PROJECT_CONTEXT_FILE]
const TRACKED_PATHS = [...TRACKED, ...TRACKED_FILES]

const LEFT_BY_UNDOING_ITS_ADDITION: Record<string, string> = {
  [PROJECT_FILE]: projectFileWithTimezone(null, UTC),
}

export interface Author {
  name: string
  email: string
}

export const SYSTEM_AUTHOR: Author = { name: 'Engine', email: 'engine@system.invalid' }

export function authorOf(subject: Principal['subject']) {
  const name = subject.name.replace(/[<>\p{Cc}]/gu, ' ').trim()
  const id = encodeURIComponent(subject.id)
  return { name: name === '' ? 'Unknown' : name, email: `${id}@users.invalid` }
}

export class StaleHead extends Error {
  constructor(
    readonly expected: string,
    readonly head: string | null,
  ) {
    super('The project changed since you loaded it. Reload and make the change again.')
    this.name = 'StaleHead'
  }
}
const ON_DISK_REFUSAL =
  'The engine is shutting down, so this change was not committed. It is still on disk and goes into the next commit after a restart.'
const NOTHING_SAVED_REFUSAL = 'The engine is shutting down; nothing was saved. Try again once it is back.'

const IGNORED = [
  'warehouse.duckdb*',
  'meta.sqlite*',
  'settings.json',
  'uploads/',
  'connector-tests/',
  'connector-pids',
]
const GITIGNORE = `# Managed by Etlo: only project files are versioned.\n${IGNORED.join('\n')}\n`

export interface HistoryEntry {
  id: string
  title: string
  at: string
  author: string
  turnId: string | null
  undoneBy: string | null
  undoes: string | null
}

type ProjectFileKind = 'dashboard' | 'model' | 'metric' | 'source' | 'connector' | 'project'

export interface ChangedFile {
  path: string
  kind: ProjectFileKind
  name: string | null
  change: 'added' | 'modified' | 'deleted'
}

interface TimelineEntry extends HistoryEntry {
  files: ChangedFile[]
}

export interface FileDiff extends ChangedFile {
  before: string | null
  after: string | null
  omitted: 'binary' | 'too-large' | null
}

const DIFF_MAX_BYTES = 512 * 1024

function classify(path: string) {
  if (TRACKED_FILES.includes(path)) return { kind: 'project' as const, name: null }
  const [top, first] = path.split('/')
  if (top === undefined || first === undefined) return null
  const id = first.replace(/\.(json|sql)$/, '')
  switch (top) {
    case 'dashboards':
      return { kind: 'dashboard' as const, name: id }
    case 'models':
      return { kind: 'model' as const, name: id }
    case 'metrics':
      return { kind: 'metric' as const, name: id }
    case 'sources':
      return { kind: 'source' as const, name: id }
    case 'connectors':
      return { kind: 'connector' as const, name: first }
    default:
      return null
  }
}

interface TreeChange {
  path: string
  before: string | null
  after: string | null
}

const GIT_BINARY_SNIFF_BYTES = 8000

function binary(content: Buffer) {
  return content.subarray(0, GIT_BINARY_SNIFF_BYTES).includes(0)
}

interface CommitOptions {
  paths?: string[]
  expectHead?: string
  trailers?: Record<string, string>
  check?: (paths: string[]) => void | Promise<void>
}

interface FileChange {
  repoPath: string
  diskPath: string
  before: Buffer | null
  after: Buffer | null
}

// isomorphic-git: a statusMatrix row's workdir is 0 for a file gone from disk, and its stage equals its head only when the index matches HEAD.
const named = ([path, head, workdir, stage]: StatusRow) => ({ path, head, workdir, stage })

const TRAILER = /^([A-Za-z-]+): (.+)$/

function parse(message: string) {
  const [title = '', ...rest] = message.trim().split('\n')
  const trailers: Record<string, string> = {}
  for (const line of rest) {
    const match = TRAILER.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) trailers[match[1]] = match[2]
  }
  return { title, turnId: trailers.Turn ?? null, undoes: trailers.Undoes ?? null }
}

function sameContent(a: Buffer | null, b: Buffer | null) {
  if (a === null || b === null) return a === b
  return a.equals(b)
}

async function projectPath(dir: string, filepath: string) {
  const path = resolve(dir, filepath)
  const parts = relative(dir, path).split(sep)
  const top = parts[0]
  const tracked = top !== undefined && TRACKED.includes(top)
  const trackedFile = parts.length === 1 && top !== undefined && TRACKED_FILES.includes(top)
  if (!tracked && !trackedFile) throw new Error(`Can't undo: ${filepath} is outside the project folders`)
  let current = dir
  for (const part of parts) {
    current = join(current, part)
    const stat = await lstat(current).catch(() => null)
    if (stat?.isSymbolicLink()) throw new Error(`Can't undo: ${filepath} is a symlink`)
  }
  return path
}

const COMMIT_FROM_INSIDE_REFUSAL =
  'A change running in the commit queue tried to commit, which would wait on itself forever; let it write its files and return, and the queue commits them.'

export type HistoryFs = PromiseFsClient

export const FS_ON_THE_THREAD_POOL: HistoryFs = fs

export class History {
  private queue: Promise<unknown> = Promise.resolve()
  private closing = false
  private readonly unit = new AsyncLocalStorage<{ running: boolean }>()
  private readonly repo: { fs: HistoryFs; dir: string }

  constructor(
    private readonly dir: string,
    historyFs: HistoryFs,
  ) {
    this.repo = { fs: historyFs, dir }
  }

  private serialized<T>(fn: () => Promise<T>, refusal: string) {
    if (this.closing) return Promise.reject(new Error(refusal))
    if (this.unit.getStore()?.running) return Promise.reject(new Error(COMMIT_FROM_INSIDE_REFUSAL))
    const next = this.queue.then(() => this.runUnit(fn))
    this.queue = next.catch(() => {})
    return next
  }

  private async runUnit<T>(fn: () => Promise<T>) {
    const unit = { running: true }
    try {
      return await this.unit.run(unit, fn)
    } finally {
      unit.running = false
    }
  }

  async close() {
    this.closing = true
    await this.queue
  }

  async init() {
    const fresh = !fs.existsSync(join(this.dir, '.git'))
    if (fresh) await (await loadGit()).init({ ...this.repo, defaultBranch: 'main' })
    const updated = await this.ensureIgnoreRules()
    if (fresh || updated) {
      await this.commit(fresh ? 'Initial project' : 'Updated ignore rules', SYSTEM_AUTHOR)
    }
  }

  private async ensureIgnoreRules() {
    const path = join(this.dir, '.gitignore')
    const existing = await readFile(path, 'utf8').catch(() => null)
    if (existing === null) {
      await writeFile(path, GITIGNORE)
      return true
    }
    const lines = existing.split('\n')
    const missing = IGNORED.filter((rule) => !lines.includes(rule))
    if (missing.length === 0) return false
    let content = existing
    if (!content.endsWith('\n')) content += '\n'
    content += `${missing.join('\n')}\n`
    await writeFile(path, content)
    return true
  }

  commit(title: string, author: Author, { paths, expectHead, trailers = {} }: CommitOptions = {}) {
    return this.serialized(async () => {
      await this.assertHead(expectHead)
      const changed = await this.stage(paths)
      if (!changed) return null
      return this.commitIndex(title, author, trailers)
    }, ON_DISK_REFUSAL)
  }

  commitChange<T>(
    title: string,
    author: Author,
    { paths, expectHead, trailers = {}, check }: CommitOptions,
    change: () => Promise<T>,
  ) {
    return this.serialized(async () => {
      await check?.(paths ?? TRACKED_PATHS)
      await this.assertHead(expectHead)
      const edited = await this.stage(paths)
      if (edited) await this.commitIndex('Changes outside the agent', author, {})
      const result = await change()
      const changed = await this.stage(paths)
      const commit = changed ? await this.commitIndex(title, author, trailers) : null
      const head = commit ?? (await this.head())
      return { result, commit, head }
    }, NOTHING_SAVED_REFUSAL)
  }

  inQueue<T>(work: () => Promise<T>, expectHead?: string) {
    return this.serialized(async () => {
      await this.assertHead(expectHead)
      return work()
    }, NOTHING_SAVED_REFUSAL)
  }

  async log(depth = 50): Promise<HistoryEntry[]> {
    return (await this.logWithParents(depth)).map(({ parent: _, ...entry }) => entry)
  }

  private async logWithParents(
    depth: number,
    cache?: object,
  ): Promise<(HistoryEntry & { parent: string | undefined })[]> {
    const commits = await this.readLog(depth, cache)
    const parsed = commits.map(({ oid, commit }) => ({
      oid,
      parent: commit.parent[0],
      at: commit.author.timestamp,
      author: commit.author.name,
      ...parse(commit.message),
    }))
    const undoneBy = new Map<string, string>()
    for (const { oid, undoes } of parsed) {
      if (undoes !== null) undoneBy.set(undoes, oid)
    }
    return parsed.map(({ oid, parent, at, author, title, turnId, undoes }) => ({
      id: oid,
      parent,
      title,
      at: new Date(at * 1000).toISOString(),
      author,
      turnId,
      undoneBy: undoneBy.get(oid) ?? null,
      undoes,
    }))
  }

  private readonly timelineFilesCache = new Map<string, ChangedFile[]>()
  private verifiedHead: string | null = null

  async timeline(depth = 50) {
    const cache = {}
    const entries = await this.logWithParents(depth, cache)
    return Promise.all(
      entries.map(async ({ parent, ...entry }) => {
        const key = `${entry.id}:${parent ?? ''}`
        let files = this.timelineFilesCache.get(key)
        if (files === undefined) {
          const changes = await this.projectChanges(entry.id, parent, cache)
          files = changes.map(({ file }) => file)
          if (this.timelineFilesCache.size >= 500) {
            const oldest = this.timelineFilesCache.keys().next().value
            if (oldest !== undefined) this.timelineFilesCache.delete(oldest)
          }
          this.timelineFilesCache.set(key, files)
        }
        return { ...entry, files } satisfies TimelineEntry
      }),
    )
  }

  async diff(id: string) {
    const changes = await this.projectChanges(id)
    return Promise.all(changes.map(({ file, blobs }) => this.fileDiff(file, blobs)))
  }

  async undo(id: string, author: Author, check?: CommitOptions['check']) {
    const { entry, changes } = await this.undoableChange(id)
    const paths = changes.map((change) => change.repoPath)
    await this.commitChange(
      `Undo: ${entry.title}`,
      author,
      { paths, trailers: { Undoes: entry.id }, check },
      async () => {
        await this.assertUnchanged(changes)
        await this.restore(changes)
      },
    )
    return { undone: entry.id, files: paths }
  }

  async changedPaths(id: string) {
    const { changes } = await this.undoableChange(id)
    return changes.map((change) => change.repoPath)
  }

  async differsFromHead(paths: string[]) {
    if (paths.length === 0) return false
    const rows = await this.status(paths)
    return rows.some((row) => row.workdir !== row.head)
  }

  async head() {
    const oid = await this.resolveHead()
    if (oid === null) return null
    if (oid === this.verifiedHead) return oid
    await (await loadGit()).readCommit({ ...this.repo, oid })
    this.verifiedHead = oid
    return oid
  }

  private async undoableChange(id: string) {
    const entry = await this.findEntry(id)
    const parent = await this.parentOf(entry.id)
    if (!parent) throw new Error("The initial project can't be undone")
    const changes = await this.changesBetween(parent, entry.id)
    return { entry, changes }
  }

  private async findEntry(id: string) {
    const entries = await this.log(500)
    const entry = entries.find((e) => e.id.startsWith(id))
    if (!entry) throw new Error(`Unknown change "${id}"`)
    if (entry.undoneBy) throw new Error('That change was already undone')
    return entry
  }

  private async changesBetween(parent: string, commit: string) {
    const changes: FileChange[] = []
    const differing = await this.treeChanges(parent, commit)
    for (const { path, before, after } of differing) {
      const diskPath = await projectPath(this.dir, path)
      const [beforeContent, afterContent] = await Promise.all([this.blob(before), this.blob(after)])
      changes.push({ repoPath: path, diskPath, before: beforeContent, after: afterContent })
    }
    return changes
  }

  private async projectChanges(id: string, knownParent?: string | null, cache?: object) {
    const parent = knownParent === undefined ? await this.parentOf(id, cache) : (knownParent ?? undefined)
    const changes = await this.treeChanges(parent, id, cache)
    return changes.flatMap((blobs) => {
      const classified = classify(blobs.path)
      if (classified === null) return []
      let change: ChangedFile['change'] = 'modified'
      if (blobs.before === null) change = 'added'
      else if (blobs.after === null) change = 'deleted'
      const file: ChangedFile = { path: blobs.path, ...classified, change }
      return [{ file, blobs }]
    })
  }

  private async fileDiff(file: ChangedFile, blobs: TreeChange) {
    const [before, after] = await Promise.all([this.blob(blobs.before), this.blob(blobs.after)])
    const sides = [before, after].filter((side) => side !== null)
    let omitted: FileDiff['omitted'] = null
    if (sides.some((side) => side.length > DIFF_MAX_BYTES)) omitted = 'too-large'
    else if (sides.some(binary)) omitted = 'binary'
    if (omitted !== null) return { ...file, before: null, after: null, omitted } satisfies FileDiff
    const text = (side: Buffer | null) => side?.toString('utf8') ?? null
    return { ...file, before: text(before), after: text(after), omitted } satisfies FileDiff
  }

  private async assertUnchanged(changes: FileChange[]) {
    const conflicts: string[] = []
    for (const change of changes) {
      const current = await readFile(change.diskPath).catch(() => null)
      if (!sameContent(current, change.after)) conflicts.push(change.repoPath)
    }
    if (conflicts.length > 0) {
      throw new Error(`Can't undo: ${conflicts.join(', ')} changed since. Undo the later changes first.`)
    }
  }

  private async restore(changes: FileChange[]) {
    for (const { repoPath, diskPath, before } of changes) {
      const left = LEFT_BY_UNDOING_ITS_ADDITION[repoPath]
      if (before === null && left !== undefined) {
        await writeFile(diskPath, left)
      } else if (before === null) {
        await rm(diskPath, { force: true })
      } else {
        await mkdir(dirname(diskPath), { recursive: true })
        await writeFile(diskPath, before)
      }
    }
  }

  private async status(paths: string[]) {
    const rows = await (await loadGit()).statusMatrix({ ...this.repo, filepaths: paths })
    return rows.map(named)
  }

  private async assertHead(expected: string | undefined) {
    if (expected === undefined) return
    const head = await this.head()
    if (head !== expected) throw new StaleHead(expected, head)
  }

  private async stage(paths: string[] = TRACKED_PATHS) {
    const rows = await this.status(paths)
    const deletedRows = rows.filter((row) => row.workdir === 0 && row.stage !== 0)
    const modifiedRows = rows.filter((row) => row.workdir !== 0 && row.workdir !== row.stage)
    if (deletedRows.length > 0) {
      await (await loadGit()).remove({ ...this.repo, filepath: deletedRows.map((row) => row.path) })
    }
    if (modifiedRows.length > 0) {
      await (await loadGit()).add({ ...this.repo, filepath: modifiedRows.map((row) => row.path) })
    }
    if (deletedRows.length === 0 && modifiedRows.length === 0) {
      return rows.some((row) => row.head !== row.stage)
    }
    const alreadyChanged =
      deletedRows.some((row) => row.head !== 0) ||
      modifiedRows.some((row) => row.head === 0) ||
      rows.some((row) => row.head !== row.stage && row.workdir === row.stage)
    if (alreadyChanged) return true
    const recheck = modifiedRows.filter((row) => row.head === 1).map((row) => row.path)
    if (recheck.length === 0) return false
    const staged = await this.status(recheck)
    return staged.some((row) => row.head !== row.stage)
  }

  private async commitIndex(title: string, author: Author, trailers: Record<string, string>) {
    const lines = Object.entries(trailers).map(([key, value]) => `${key}: ${value}`)
    const message = lines.length > 0 ? `${title}\n\n${lines.join('\n')}` : title
    return (await loadGit()).commit({ ...this.repo, message, author })
  }

  private async readLog(depth: number, cache?: object) {
    const head = await this.resolveHead()
    if (head === null) return []
    return (await loadGit()).log({ ...this.repo, ref: head, depth, ...(cache ? { cache } : {}) })
  }

  private async resolveHead() {
    const git = await loadGit()
    try {
      return await git.resolveRef({ ...this.repo, ref: 'HEAD' })
    } catch (error: unknown) {
      if (error instanceof git.Errors.NotFoundError) return null
      throw error
    }
  }

  private async parentOf(oid: string, cache?: object) {
    if (!/^[0-9a-f]{40}$/.test(oid)) {
      throw new Error(`Unknown change "${oid}": pick one from the history list`)
    }
    const git = await loadGit()
    try {
      const { commit } = await git.readCommit({ ...this.repo, oid, ...(cache ? { cache } : {}) })
      return commit.parent[0]
    } catch (error: unknown) {
      if (error instanceof git.Errors.NotFoundError || error instanceof git.Errors.ObjectTypeError) {
        throw new Error(`Unknown change "${oid}": pick one from the history list`, { cause: error })
      }
      throw error
    }
  }

  private async treeChanges(parent: string | undefined, commit: string, cache?: object) {
    const git = await loadGit()
    const trees = [git.TREE({ ref: commit })]
    if (parent !== undefined) trees.unshift(git.TREE({ ref: parent }))
    const changes: (TreeChange | undefined)[] | undefined = await git.walk({
      ...this.repo,
      ...(cache ? { cache } : {}),
      trees,
      map: async (path, entries) => {
        const [before, after] = parent === undefined ? [null, entries[0]] : entries
        const [beforeOid, afterOid] = await Promise.all([before?.oid(), after?.oid()])
        // isomorphic-git: returning null for a tree skips its children.
        if (beforeOid === afterOid) return null
        const [beforeType, afterType] = await Promise.all([before?.type(), after?.type()])
        if (beforeType !== 'blob' && afterType !== 'blob') return undefined
        return {
          path,
          before: beforeType === 'blob' ? (beforeOid ?? null) : null,
          after: afterType === 'blob' ? (afterOid ?? null) : null,
        }
      },
    })
    return (changes ?? []).filter((change) => change !== undefined)
  }

  private async blob(oid: string | null) {
    if (oid === null) return null
    const { blob } = await (await loadGit()).readBlob({ ...this.repo, oid })
    return Buffer.from(blob)
  }
}
