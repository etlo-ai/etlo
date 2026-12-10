import { existsSync } from 'node:fs'
import { lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

const isFileName = (name: string) =>
  name !== '.' && name !== '..' && basename(name) === name && !name.includes('\\')

const isScriptFileName = (file: string) => file.endsWith('.js') && isFileName(file)

export async function readConnectorSpec(
  connectorsDir: string,
  id: string,
): Promise<{ id: string; spec: unknown } | null> {
  if (!isFileName(id)) return null
  const dir = join(connectorsDir, id)
  try {
    return { id, spec: JSON.parse(await readFile(join(dir, 'connector.json'), 'utf8')) as unknown }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    if (code === 'ENOTDIR' && (await stat(dir).catch(() => null))?.isFile()) return null
    if (error instanceof SyntaxError || code === 'EISDIR') {
      return { id, spec: { invalidJson: (error as Error).message } }
    }
    throw error
  }
}

export async function writeConnectorSpec(connectorsDir: string, id: string, spec: unknown) {
  await mkdir(join(connectorsDir, id), { recursive: true })
  await writeFile(join(connectorsDir, id, 'connector.json'), JSON.stringify(spec, null, 2))
}

export async function readConnectorScripts(
  connectorsDir: string,
  id: string,
  files: readonly string[],
): Promise<Record<string, string>> {
  if (!isFileName(id)) throw new Error(`${id} is not a connector's folder in connectors/`)
  const read = await Promise.all(
    files.filter(isScriptFileName).map(async (file) => {
      const path = join(connectorsDir, id, file)
      const found = await lstat(path).catch(() => null)
      return found?.isFile() ? [[file, await readFile(path, 'utf8')] as const] : []
    }),
  )
  return Object.fromEntries(read.flat())
}

function connectorScriptFile(connectorsDir: string, id: string, file: string) {
  if (!isScriptFileName(file)) {
    throw new Error(
      `${file} is not a script file name: a script is a .js file beside connector.json, e.g. invoice.js`,
    )
  }
  return join(connectorsDir, id, file)
}

export async function writeConnectorScripts(
  connectorsDir: string,
  id: string,
  scripts: Record<string, string>,
) {
  const files = Object.entries(scripts).map(([file, text]) => ({
    file,
    text,
    path: connectorScriptFile(connectorsDir, id, file),
  }))
  for (const { file, path } of files) {
    const found = await lstat(path).catch(() => null)
    if (found?.isSymbolicLink()) {
      throw new Error(`connectors/${id}/${file} is a link, not a file; delete it, then save the script again`)
    }
  }
  for (const { path, text } of files) {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, text)
  }
}

export async function deleteConnectorScript(connectorsDir: string, id: string, file: string) {
  await rm(connectorScriptFile(connectorsDir, id, file), { force: true })
}

export async function readConnectorAddedFrom(connectorsDir: string, id: string): Promise<unknown> {
  const path = [
    join(connectorsDir, id, 'added-from.json'),
    join(connectorsDir, id, 'customized-from.json'),
  ].find((candidate) => existsSync(candidate))
  if (!path) return null
  return JSON.parse(await readFile(path, 'utf8')) as unknown
}

export async function writeConnectorAddedFrom(connectorsDir: string, id: string, from: unknown) {
  await mkdir(join(connectorsDir, id), { recursive: true })
  await writeFile(join(connectorsDir, id, 'added-from.json'), `${JSON.stringify(from, null, 2)}\n`)
}
