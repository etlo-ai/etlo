import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DashboardFolder } from '../shared/types.ts'
import { PROJECT_FILE } from './project-file.ts'
import { ID, validateId } from './workspace-ids.ts'

const MAX_FOLDER_NAME = 60
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/

function parseProjectObjectLenient(text: string | null): Record<string, unknown> {
  if (text === null) return {}
  try {
    const file: unknown = JSON.parse(text)
    return typeof file === 'object' && file !== null && !Array.isArray(file)
      ? (file as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function parseProjectObjectStrict(text: string | null): Record<string, unknown> {
  if (text === null) return {}
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch (error) {
    throw new Error(
      `Couldn't save folders because ${PROJECT_FILE} is not valid JSON; fix ${PROJECT_FILE} or undo the change in History, then try again`,
      { cause: error },
    )
  }
  if (typeof file !== 'object' || file === null || Array.isArray(file)) {
    throw new Error(
      `Couldn't save folders because ${PROJECT_FILE} must hold a JSON object; fix ${PROJECT_FILE} or undo the change in History, then try again`,
    )
  }
  return file as Record<string, unknown>
}

function parseFolderName(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '') throw new Error('A folder needs a name; type one')
  if (/[\r\n]/.test(trimmed)) throw new Error('A folder name is one line; remove the line breaks')
  if (trimmed.length > MAX_FOLDER_NAME) {
    throw new Error(`A folder name is at most ${MAX_FOLDER_NAME} characters; shorten it`)
  }
  return trimmed
}

function parseFolderColor(color: string | null | undefined): string | undefined {
  if (color === undefined || color === null) return undefined
  const trimmed = color.trim().toLowerCase()
  if (!HEX_COLOR.test(trimmed)) {
    throw new Error(`Invalid folder color "${color}": use a 6-digit hex color such as "#5c8dd6"`)
  }
  return trimmed
}

function slugBase(name: string): string {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const prefixed = raw === '' ? 'folder' : /^[a-z]/.test(raw) ? raw : `f_${raw}`
  return prefixed.slice(0, 56)
}

function nextFolderId(name: string, existingIds: ReadonlySet<string>): string {
  const base = slugBase(name)
  const valid = (candidate: string) => {
    if (existingIds.has(candidate)) return false
    try {
      validateId(candidate)
      return true
    } catch {
      return false
    }
  }
  if (valid(base)) return base
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const tail = `_${suffix}`
    const candidate = `${base.slice(0, 63 - tail.length)}${tail}`
    if (valid(candidate)) return candidate
  }
  throw new Error('Could not pick a unique id for this folder; choose a different name')
}

function parseRawDashboards(raw: unknown, seenDashboards: Set<string>): string[] {
  if (!Array.isArray(raw)) return []
  const dashboards: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item === '' || seenDashboards.has(item)) continue
    seenDashboards.add(item)
    dashboards.push(item)
  }
  return dashboards
}

function validRawName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const name = raw.trim()
  if (name === '' || /[\r\n]/.test(name) || name.length > MAX_FOLDER_NAME) return null
  return name
}

function validRawColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return HEX_COLOR.test(trimmed) ? trimmed.toLowerCase() : undefined
}

function parseRawFolder(
  entry: unknown,
  seenIds: Set<string>,
  seenDashboards: Set<string>,
): DashboardFolder | null {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null
  const record = entry as Record<string, unknown>
  if (typeof record.id !== 'string' || !ID.test(record.id) || seenIds.has(record.id)) return null
  const name = validRawName(record.name)
  if (name === null) return null
  const color = validRawColor(record.color)
  const dashboards = parseRawDashboards(record.dashboards, seenDashboards)
  seenIds.add(record.id)
  return color ? { id: record.id, name, color, dashboards } : { id: record.id, name, dashboards }
}

export function readDashboardFolders(text: string | null): DashboardFolder[] {
  const raw = parseProjectObjectLenient(text).dashboardFolders
  if (!Array.isArray(raw)) return []
  const seenIds = new Set<string>()
  const seenDashboards = new Set<string>()
  const folders: DashboardFolder[] = []
  for (const entry of raw) {
    const parsed = parseRawFolder(entry, seenIds, seenDashboards)
    if (parsed !== null) folders.push(parsed)
  }
  return folders
}

export function projectFileWithDashboardFolders(
  text: string | null,
  folders: readonly DashboardFolder[],
): string {
  const next: Record<string, unknown> = { ...parseProjectObjectStrict(text) }
  if (folders.length === 0) {
    delete next.dashboardFolders
  } else {
    next.dashboardFolders = folders.map((folder) =>
      folder.color !== undefined
        ? { id: folder.id, name: folder.name, color: folder.color, dashboards: folder.dashboards }
        : { id: folder.id, name: folder.name, dashboards: folder.dashboards },
    )
  }
  return `${JSON.stringify(next, null, 2)}\n`
}

async function assertRegularProjectFile(path: string): Promise<boolean> {
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  if (info.isSymbolicLink()) {
    throw new Error(`${PROJECT_FILE} is a link, not a file; delete it, then try again`)
  }
  if (!info.isFile()) {
    throw new Error(`${PROJECT_FILE} is not a regular file; replace it with a regular file, then try again`)
  }
  return true
}

async function readProjectText(root: string, strict: boolean): Promise<string | null> {
  const path = join(root, PROJECT_FILE)
  try {
    const exists = await assertRegularProjectFile(path)
    if (!exists) return null
  } catch (error) {
    if (strict) throw error
    return null
  }
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

export async function readDashboardFoldersFile(root: string): Promise<DashboardFolder[]> {
  return readDashboardFolders(await readProjectText(root, false))
}

export async function writeDashboardFoldersFile(
  root: string,
  folders: readonly DashboardFolder[],
): Promise<DashboardFolder[]> {
  const path = join(root, PROJECT_FILE)
  const text = projectFileWithDashboardFolders(await readProjectText(root, true), folders)
  await assertRegularProjectFile(path)
  await writeFile(path, text)
  return readDashboardFolders(text)
}

function assertUniqueName(folders: readonly DashboardFolder[], name: string, exceptId?: string) {
  const lowered = name.toLowerCase()
  const conflict = folders.find((folder) => folder.id !== exceptId && folder.name.toLowerCase() === lowered)
  if (conflict) throw new Error(`A folder named "${conflict.name}" already exists; pick another name`)
}

function requireFolder(folders: readonly DashboardFolder[], id: string): DashboardFolder {
  const folder = folders.find((candidate) => candidate.id === id)
  if (folder) return folder
  const names = folders.map((candidate) => candidate.id)
  const has =
    names.length > 0 ? `the project's folders are ${names.join(', ')}` : 'the project has no folders yet'
  throw new Error(`Unknown folder "${id}"; ${has}`)
}

export function createDashboardFolder(
  folders: readonly DashboardFolder[],
  input: { name: string; color?: string; dashboardId?: string },
): { folder: DashboardFolder; folders: DashboardFolder[] } {
  const name = parseFolderName(input.name)
  const color = parseFolderColor(input.color)
  assertUniqueName(folders, name)
  const id = nextFolderId(name, new Set(folders.map((folder) => folder.id)))
  const base =
    input.dashboardId !== undefined ? removeDashboardFromFolders(folders, input.dashboardId) : [...folders]
  const dashboards = input.dashboardId !== undefined ? [input.dashboardId] : []
  const folder: DashboardFolder =
    color !== undefined ? { id, name, color, dashboards } : { id, name, dashboards }
  return { folder, folders: [...base, folder] }
}

export function updateDashboardFolder(
  folders: readonly DashboardFolder[],
  id: string,
  patch: { name?: string; color?: string | null },
): { folder: DashboardFolder; folders: DashboardFolder[] } {
  const existing = requireFolder(folders, id)
  const name = patch.name !== undefined ? parseFolderName(patch.name) : existing.name
  if (patch.name !== undefined) assertUniqueName(folders, name, id)
  const color = patch.color !== undefined ? parseFolderColor(patch.color) : existing.color
  const updated: DashboardFolder =
    color !== undefined
      ? { id: existing.id, name, color, dashboards: existing.dashboards }
      : { id: existing.id, name, dashboards: existing.dashboards }
  return {
    folder: updated,
    folders: folders.map((folder) => (folder.id === id ? updated : folder)),
  }
}

export function deleteDashboardFolder(
  folders: readonly DashboardFolder[],
  id: string,
): { removed: DashboardFolder; folders: DashboardFolder[] } {
  const removed = requireFolder(folders, id)
  return {
    removed,
    folders: folders.filter((folder) => folder.id !== id),
  }
}

export function removeDashboardFromFolders(
  folders: readonly DashboardFolder[],
  dashboardId: string,
): DashboardFolder[] {
  return folders.map((folder) =>
    folder.dashboards.includes(dashboardId)
      ? { ...folder, dashboards: folder.dashboards.filter((id) => id !== dashboardId) }
      : folder,
  )
}

export function moveDashboardToFolder(
  folders: readonly DashboardFolder[],
  dashboardId: string,
  folderId: string | null,
): DashboardFolder[] {
  if (folderId !== null) requireFolder(folders, folderId)
  const stripped = removeDashboardFromFolders(folders, dashboardId)
  if (folderId === null) return stripped
  return stripped.map((folder) =>
    folder.id === folderId ? { ...folder, dashboards: [...folder.dashboards, dashboardId] } : folder,
  )
}

export function insertDashboardAfterInFolder(
  folders: readonly DashboardFolder[],
  sourceDashboardId: string,
  newDashboardId: string,
): DashboardFolder[] | null {
  let changed = false
  const next = folders.map((folder) => {
    const index = folder.dashboards.indexOf(sourceDashboardId)
    if (index < 0) return folder
    changed = true
    const dashboards = folder.dashboards.filter((id) => id !== newDashboardId)
    dashboards.splice(index + 1, 0, newDashboardId)
    return { ...folder, dashboards }
  })
  return changed ? next : null
}
