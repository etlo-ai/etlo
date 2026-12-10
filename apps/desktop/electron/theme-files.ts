import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  BACKDROP_IMAGE_LIMIT,
  BUILT_IN_THEMES,
  backdropImageProblem,
  isThemeId,
  readTheme,
  themeImages,
  type Theme,
  type ThemeFiles,
  type ThemeProblem,
} from '@etlo/theme'

export const THEME_FILE = 'theme.json'
export const KEPT_IMAGE = /^backdrop-(?:light|dark)\.(?:jpg|png|webp)$/
const IMAGE_HEAD = 16

function themeProblem(key: string, message: string): ThemeProblem {
  return { key, message: `${key}: ${message}` }
}

export function isBuiltInTheme(id: string) {
  return BUILT_IN_THEMES.some((theme) => theme.id === id)
}

function slugOf(name: string) {
  const slug = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '')
  return isThemeId(slug) ? slug : 'my-theme'
}

export function writeWhole(path: string, text: string | Uint8Array) {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text)
  renameSync(temp, path)
}

export function byName(a: string, b: string) {
  return a.localeCompare(b, 'en', { sensitivity: 'base' }) || a.localeCompare(b)
}

export function readUpTo(path: string, bytes: number): string {
  return readBytesUpTo(path, bytes).toString('utf8')
}

function readBytesUpTo(path: string, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes)
  let filled = 0
  const file = openSync(path, 'r')
  try {
    while (filled < bytes) {
      const read = readSync(file, buffer, filled, bytes - filled, null)
      if (read === 0) break
      filled += read
    }
  } finally {
    closeSync(file)
  }
  return buffer.subarray(0, filled)
}

export function readSentImages(theme: Theme, sent: unknown): ThemeFiles {
  if (sent === undefined) return {}
  if (typeof sent !== 'object' || sent === null || Array.isArray(sent)) {
    throw new Error('The images sent with the theme must be its backdrop images by file name. Save it again.')
  }
  const named = themeImages(theme)
  const images: ThemeFiles = {}
  for (const [name, bytes] of Object.entries(sent)) {
    if (!named.includes(name)) {
      throw new Error(
        `The theme doesn't name ${JSON.stringify(name)} as a backdrop image, so it isn't kept. Save it again.`,
      )
    }
    if (!(bytes instanceof Uint8Array)) {
      throw new Error(`The backdrop image ${name} must arrive as bytes. Pick the image again.`)
    }
    const problem = backdropImageProblem(name, bytes)
    if (problem) throw new Error(problem)
    images[name] = bytes
  }
  return images
}

export function imageProblemAt(themesFolder: string, folder: string, name: string): string | undefined {
  const path = join(themesFolder, folder, name)
  let size: number
  let head: Buffer
  try {
    size = statSync(path).size
    head = readBytesUpTo(path, IMAGE_HEAD)
  } catch {
    return `${name} is missing from the theme's folder, or isn't a file that can be read. Put the picture back, or pick another in the theme editor.`
  }
  if (size > BACKDROP_IMAGE_LIMIT) {
    return `${name} is over the ${BACKDROP_IMAGE_LIMIT / 1024 / 1024} MB a backdrop image may be. Save the picture smaller.`
  }
  return backdropImageProblem(name, new Uint8Array(head))
}

export function folderSnapshot(themesFolder: string, folder: string): string | undefined {
  const path = join(themesFolder, folder)
  let names: string[]
  try {
    names = readdirSync(path).filter((name) => !name.startsWith('.'))
  } catch {
    return undefined
  }
  const entries = names.sort().map((name) => {
    const file = statSync(join(path, name), { throwIfNoEntry: false })
    const theme = name === THEME_FILE && file?.isFile()
    return [name, file?.size, file?.mtimeMs, theme && readFileSync(join(path, name)).toString('base64')]
  })
  return JSON.stringify(entries)
}

function readThemeJson(themesFolder: string, folder: string): { held: unknown } | { problem: ThemeProblem } {
  let text: string
  try {
    text = readFileSync(join(themesFolder, folder, THEME_FILE), 'utf8')
  } catch {
    const message = `is missing or can't be read. A theme's folder holds the theme in a file named ${THEME_FILE}.`
    return { problem: themeProblem(THEME_FILE, message) }
  }
  try {
    return { held: JSON.parse(text) }
  } catch (error) {
    const message = `is not JSON (${(error as Error).message}). Fix the file, or delete the theme.`
    return { problem: themeProblem(THEME_FILE, message) }
  }
}

function backdropProblems(themesFolder: string, folder: string, theme: Theme): ThemeProblem[] {
  const problems: ThemeProblem[] = []
  for (const appearance of ['light', 'dark'] as const) {
    const name = theme[appearance]?.backdrop?.image
    const wrong = name && imageProblemAt(themesFolder, folder, name)
    if (wrong) problems.push(themeProblem(`${appearance}.backdrop.image`, wrong))
  }
  return problems
}

export function readThemeFolder(
  themesFolder: string,
  folder: string,
): { theme: Theme } | { problems: ThemeProblem[] } {
  if (!isThemeId(folder)) {
    const message = `"${folder}" is not a name a theme's folder can have. Rename the folder to the theme's id: lowercase letters and digits with single hyphens between them, such as "${slugOf(folder)}".`
    return { problems: [themeProblem('folder', message)] }
  }
  const json = readThemeJson(themesFolder, folder)
  if ('problem' in json) return { problems: [json.problem] }
  const read = readTheme(json.held)
  if ('problems' in read) return read
  if (isBuiltInTheme(folder)) {
    const message = `"${folder}" is a built-in theme's id. Rename the folder, and write its new name as the id.`
    return { problems: [themeProblem('id', message)] }
  }
  if (read.theme.id !== folder) {
    const message = `is "${read.theme.id}" and the folder is "${folder}". Write "${folder}", or rename the folder: a theme's id is its folder's name.`
    return { problems: [themeProblem('id', message)] }
  }
  const images = backdropProblems(themesFolder, folder, read.theme)
  return images.length > 0 ? { problems: images } : read
}
