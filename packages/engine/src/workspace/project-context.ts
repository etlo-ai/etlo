import { errorMessage } from '@etlo/connector-sdk'
import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const PROJECT_CONTEXT_FILE = 'context.md'
const MAX_PROJECT_CONTEXT_BYTES = 8 * 1024

export type ProjectContext =
  | { kind: 'present'; markdown: string; bytes: number }
  | { kind: 'missing'; markdown: ''; bytes: 0 }
  | { kind: 'problem'; markdown: ''; bytes: number; problem: string }

const MISSING_PROJECT_CONTEXT: ProjectContext = { kind: 'missing', markdown: '', bytes: 0 }

function projectContextTooLargeMessage(bytes: number) {
  return `${PROJECT_CONTEXT_FILE} is ${bytes.toLocaleString('en-US')} bytes, over the 8 KB (${MAX_PROJECT_CONTEXT_BYTES.toLocaleString('en-US')} bytes) limit. Shorten it and try again.`
}

export function assertProjectContextSize(markdown: string) {
  const bytes = Buffer.byteLength(markdown, 'utf8')
  if (bytes > MAX_PROJECT_CONTEXT_BYTES) throw new Error(projectContextTooLargeMessage(bytes))
  return bytes
}

function readProjectContext(text: string | null): ProjectContext {
  if (text === null || text.trim() === '') return MISSING_PROJECT_CONTEXT
  const bytes = Buffer.byteLength(text, 'utf8')
  if (bytes > MAX_PROJECT_CONTEXT_BYTES) {
    return {
      kind: 'problem',
      markdown: '',
      bytes,
      problem: `${PROJECT_CONTEXT_FILE} is ${bytes.toLocaleString('en-US')} bytes, over the 8 KB (${MAX_PROJECT_CONTEXT_BYTES.toLocaleString('en-US')} bytes) limit. Shorten it, or undo the change in History.`,
    }
  }
  return { kind: 'present', markdown: text, bytes }
}

function readContextError(error: unknown): ProjectContext {
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return MISSING_PROJECT_CONTEXT
  return {
    kind: 'problem',
    markdown: '',
    bytes: 0,
    problem: `Couldn't read ${PROJECT_CONTEXT_FILE}: ${errorMessage(error)}. Check its file permissions or replace it.`,
  }
}

export async function readProjectContextFile(root: string): Promise<ProjectContext> {
  const path = join(root, PROJECT_CONTEXT_FILE)
  let stat: Awaited<ReturnType<typeof lstat>>
  try {
    stat = await lstat(path)
  } catch (error) {
    return readContextError(error)
  }
  if (stat.isSymbolicLink()) {
    return {
      kind: 'problem',
      markdown: '',
      bytes: 0,
      problem: `${PROJECT_CONTEXT_FILE} is a link, not a file. Replace it with a regular file or undo the change in History.`,
    }
  }
  if (!stat.isFile()) {
    return {
      kind: 'problem',
      markdown: '',
      bytes: 0,
      problem: `${PROJECT_CONTEXT_FILE} is not a regular file. Replace it or undo the change in History.`,
    }
  }
  if (stat.size > MAX_PROJECT_CONTEXT_BYTES) {
    return {
      kind: 'problem',
      markdown: '',
      bytes: stat.size,
      problem: projectContextTooLargeMessage(stat.size),
    }
  }
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    return readContextError(error)
  }
  return readProjectContext(text)
}

export async function writeProjectContextFile(root: string, markdown: string): Promise<ProjectContext> {
  const bytes = assertProjectContextSize(markdown)
  const path = join(root, PROJECT_CONTEXT_FILE)
  const found = await lstat(path).catch(() => null)
  if (found?.isSymbolicLink()) {
    throw new Error(`${PROJECT_CONTEXT_FILE} is a link, not a file; delete it, then save again`)
  }
  if (markdown.trim() === '') {
    await rm(path, { force: true })
    return MISSING_PROJECT_CONTEXT
  }
  await writeFile(path, markdown)
  return { kind: 'present', markdown, bytes }
}
