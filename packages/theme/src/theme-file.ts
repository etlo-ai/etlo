import { BACKDROP_IMAGE_LIMIT, backdropImageProblem } from './backdrop'
import { base64Length, fromBase64, toBase64 } from './base64'
import { utf8Length } from './text'
import { readTheme, type Theme, type ThemeProblem } from './theme'

const THEME_FILE_VERSION = 3

const THEME_ROOM_BYTES = 1_000_000

const BACKDROP_IMAGES_ONE_PER_VARIANT = 2

export const THEME_FILE_LIMIT =
  THEME_ROOM_BYTES + BACKDROP_IMAGES_ONE_PER_VARIANT * base64Length(BACKDROP_IMAGE_LIMIT)

export const THEME_FILE_EXTENSION = 'etlotheme'

const KIND = 'etlo-theme'

const FILE_KEYS = ['kind', 'version', 'theme', 'files']

interface ThemeFile {
  kind: typeof KIND
  version: number
  theme: Theme
  files?: Record<string, string>
}

export type ThemeFiles = Record<string, Uint8Array>

export function themeImages(theme: Theme): string[] {
  const names = [theme.light?.backdrop?.image, theme.dark?.backdrop?.image]
  return [...new Set(names.filter((name) => name !== undefined))]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function refusal(key: string, message: string): { problems: ThemeProblem[] } {
  return { problems: [{ key, message: `${key}: ${message}` }] }
}

export function themeFileText(theme: Theme, files: ThemeFiles = {}): string {
  const images = themeImages(theme)
  const backdrop = theme.light?.backdrop !== undefined || theme.dark?.backdrop !== undefined
  const version = theme.css !== undefined ? 3 : backdrop ? 2 : 1
  const file: ThemeFile = { kind: KIND, version, theme }
  if (images.length > 0) {
    file.files = Object.fromEntries(
      images.map((name) => {
        const bytes = files[name]
        if (!bytes) {
          throw new Error(`The theme ${theme.id} names the backdrop image ${name}, which wasn't given.`)
        }
        return [name, toBase64(bytes)]
      }),
    )
  }
  return `${JSON.stringify(file, null, 2)}\n`
}

function readFiles(value: unknown, theme: Theme, problems: ThemeProblem[]): ThemeFiles {
  const refuse = (key: string, message: string) => void problems.push({ key, message: `${key}: ${message}` })
  const named = themeImages(theme)
  const held = value ?? {}
  if (!isRecord(held)) {
    refuse(
      'files',
      'must be an object of backdrop images by file name, each as base64. Export the theme again.',
    )
    return {}
  }
  const files: ThemeFiles = {}
  for (const [name, text] of Object.entries(held)) {
    if (!named.includes(name)) {
      refuse(
        `files.${name}`,
        `is a file the theme doesn't name as a backdrop image. Remove it, or export the theme again.`,
      )
      continue
    }
    const bytes = typeof text === 'string' ? fromBase64(text) : undefined
    if (!bytes) {
      refuse(`files.${name}`, 'is not base64. Export the theme again.')
      continue
    }
    const problem = backdropImageProblem(name, bytes)
    if (problem) refuse(`files.${name}`, `${problem} Export the theme again.`)
    else files[name] = bytes
  }
  for (const name of named) {
    if (!(name in held)) {
      refuse(
        `files.${name}`,
        `is missing: the theme names it as a backdrop image. Export the theme again, with its image.`,
      )
    }
  }
  return files
}

export function readThemeFile(
  text: string,
): { theme: Theme; files: ThemeFiles } | { problems: ThemeProblem[] } {
  if (utf8Length(text) > THEME_FILE_LIMIT) {
    return refusal(
      'file',
      `is larger than ${Math.round(THEME_FILE_LIMIT / 100_000) / 10} MB, the most an exported theme holds. This is not a theme exported from Etlo.`,
    )
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return refusal(
      'file',
      `is not JSON (${(error as Error).message}), so it is not a theme exported from Etlo.`,
    )
  }
  if (!isRecord(value) || value.kind !== KIND) {
    return refusal(
      'file',
      `is not a theme exported from Etlo: such a file holds "kind": "${KIND}". Export the theme from Etlo's Settings, under Appearance.`,
    )
  }
  const { version } = value
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return refusal(
      'version',
      `must be a whole number from 1 to ${THEME_FILE_VERSION}, the version of the exported file. Export the theme again.`,
    )
  }
  if (version > THEME_FILE_VERSION) {
    return refusal(
      'version',
      `is ${version}, and this version of Etlo reads exported themes up to version ${THEME_FILE_VERSION}. The file was exported from a newer version of Etlo: update Etlo to import it.`,
    )
  }
  const problems: ThemeProblem[] = []
  for (const key of Object.keys(value)) {
    if (!FILE_KEYS.includes(key)) {
      problems.push({
        key,
        message: `${key}: is not a key this version of Etlo reads in an exported theme. The keys are ${FILE_KEYS.join(', ')}.`,
      })
    }
  }
  const read = readTheme(value.theme)
  if ('problems' in read) {
    for (const { key, message } of read.problems) {
      const inFile = key === 'theme' ? key : `theme.${key}`
      problems.push({ key: inFile, message: `${inFile}${message.slice(key.length)}` })
    }
  }
  if ('problems' in read) return { problems }
  const files = readFiles(value.files, read.theme, problems)
  return problems.length > 0 ? { problems } : { theme: read.theme, files }
}
