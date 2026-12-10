import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, watch } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  BUILT_IN_THEMES,
  THEME_FILE_LIMIT,
  backdropImageMedia,
  backdropImageProblem,
  isThemeId,
  readTheme,
  readThemeFile,
  themeFileText,
  themeImages,
  type Theme,
  type ThemeAppearance,
  type ThemeFiles,
} from '@etlo/theme'
import {
  DEFAULT_CHOICES,
  themeChoicesFrom,
  type ThemeChoices,
  type ThemesState,
  type UnreadableTheme,
} from '../shared/theme-choices'
import { readOldChoices, removeOldChoices } from './appearance'
import {
  byName,
  folderSnapshot,
  imageProblemAt,
  isBuiltInTheme,
  KEPT_IMAGE,
  readSentImages,
  readThemeFolder,
  readUpTo,
  THEME_FILE,
  writeWhole,
} from './theme-files'

const FOLDER = 'themes'
const ID_LENGTH = 64
const NAME_LENGTH = 80
const CHOICES_FILE = 'theme-choices.json'
const SETTLE_MS = 60
const SET_ASIDE = '.undo-'

export interface ThemeExport {
  theme: Theme
  text: string
}

export interface ExistingTheme {
  name: string
  builtIn: boolean
}

export interface ThemeImport {
  file: string
  theme: Theme
  existing: ExistingTheme | undefined
}

export type ImportChoice = 'replace' | 'keep-both'

export interface ThemeKeep {
  theme: Theme
  receipt: string
}

export interface KeepUndo {
  stayed: string | undefined
}

interface KeepRecord {
  folder: string
  name: string
  left: string
  replaced: { theme: Theme; pictures: ThemeFiles } | undefined
}

export class ThemeStore {
  private readonly folder: string
  private readonly keeps = new Map<string, KeepRecord>()

  constructor(
    private readonly dataFolder: string,
    private readonly undoChecked: () => void = () => {},
  ) {
    this.folder = join(dataFolder, FOLDER)
    this.putBackSetAside()
  }

  state(): ThemesState {
    const themes: Theme[] = []
    const unreadable: UnreadableTheme[] = []
    for (const folder of this.themeFolders()) {
      const read = this.read(folder)
      if ('theme' in read) themes.push(read.theme)
      else unreadable.push({ folder, problems: read.problems })
    }
    themes.sort((a, b) => byName(a.name, b.name) || byName(a.id, b.id))
    unreadable.sort((a, b) => byName(a.folder, b.folder))
    return { themes, unreadable, choices: this.choices(), imageStamps: this.imageStamps(themes) }
  }

  private imageStamps(themes: Theme[]): Record<string, string> {
    const stamps: Record<string, string> = {}
    for (const theme of themes) {
      for (const name of themeImages(theme)) {
        const file = statSync(join(this.folder, theme.id, name), { throwIfNoEntry: false })
        if (file) stamps[`${theme.id}/${name}`] = `${file.ino}-${file.size}-${file.ctimeMs}`
      }
    }
    return stamps
  }

  setChoices(sent: unknown): ThemeChoices {
    const choices = themeChoicesFrom(sent)
    writeWhole(join(this.dataFolder, CHOICES_FILE), `${JSON.stringify(choices)}\n`)
    return choices
  }

  save(sent: unknown, images?: unknown): Theme {
    const theme = this.sentTheme(sent)
    this.refuseLink(theme.id)
    this.write(theme.id, theme, images)
    return theme
  }

  private write(folder: string, theme: Theme, images: unknown) {
    const sentImages = readSentImages(theme, images)
    const path = join(this.folder, folder)
    for (const name of themeImages(theme)) {
      if (name in sentImages) continue
      const problem = imageProblemAt(this.folder, folder, name)
      if (problem) throw new Error(`The theme can't be kept: ${problem}`)
    }
    mkdirSync(path, { recursive: true })
    for (const [name, bytes] of Object.entries(sentImages)) writeWhole(join(path, name), bytes)
    writeWhole(join(path, THEME_FILE), `${JSON.stringify(theme, null, 2)}\n`)
    const named = themeImages(theme)
    for (const file of readdirSync(path)) {
      if (KEPT_IMAGE.test(file) && !named.includes(file)) rmSync(join(path, file), { force: true })
    }
  }

  keep(sent: unknown): ThemeKeep {
    const proposed = this.sentTheme(sent)
    const replaced = this.savedOver(proposed)
    const theme = this.save(proposed)
    const left = folderSnapshot(this.folder, theme.id)
    if (left === undefined) {
      throw new Error(
        `Couldn't snapshot kept theme "${theme.id}" after saving. Change or delete the theme in Settings, under Appearance.`,
      )
    }
    const receipt = randomUUID()
    this.keeps.set(receipt, { folder: theme.id, name: theme.name, left, replaced })
    return { theme, receipt }
  }

  undoKeep(receipt: unknown): KeepUndo {
    const kept = typeof receipt === 'string' ? this.keeps.get(receipt) : undefined
    if (!kept) {
      throw new Error(
        'There is no Keep to undo: it was undone already, or Etlo was restarted since. Change or delete the theme in Settings, under Appearance.',
      )
    }
    const undo = this.undo(kept)
    this.keeps.delete(receipt as string)
    return undo
  }

  private undo(kept: KeepRecord): KeepUndo {
    this.refuseLink(kept.folder)
    if (!this.setAside(kept.folder)) return { stayed: undefined }
    const aside = `${SET_ASIDE}${kept.folder}`
    const held = folderSnapshot(this.folder, aside)
    this.undoChecked()
    if (held !== kept.left) {
      this.putBack(kept.folder)
      const now = this.read(kept.folder)
      return { stayed: 'theme' in now ? now.theme.name : kept.name }
    }
    if (!kept.replaced) {
      rmSync(join(this.folder, aside), { recursive: true, force: true })
      return { stayed: undefined }
    }
    try {
      this.write(aside, kept.replaced.theme, kept.replaced.pictures)
    } finally {
      this.putBack(kept.folder)
    }
    return { stayed: undefined }
  }

  private setAside(folder: string): boolean {
    const aside = join(this.folder, `${SET_ASIDE}${folder}`)
    try {
      renameSync(join(this.folder, folder), aside)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw new Error(
        `Undo couldn't set the theme's folder aside as ${aside} (${(error as Error).message}). If a folder is there, an earlier Undo left it: move what you need out of it, delete it, and press Undo again.`,
        { cause: error },
      )
    }
  }

  private putBack(folder: string) {
    const aside = join(this.folder, `${SET_ASIDE}${folder}`)
    try {
      renameSync(aside, join(this.folder, folder))
    } catch (error) {
      throw new Error(
        `Undo set the theme's folder aside as ${aside} and couldn't move it back (${(error as Error).message}): something else is named "${folder}" in the themes folder now. Nothing was deleted. Move what you need from the folder set aside into that one, then delete the one set aside.`,
        { cause: error },
      )
    }
  }

  private putBackSetAside() {
    let names: string[]
    try {
      names = readdirSync(this.folder)
    } catch {
      return
    }
    for (const name of names) {
      const folder = name.startsWith(SET_ASIDE) ? name.slice(SET_ASIDE.length) : undefined
      if (folder === undefined || !isThemeId(folder)) continue
      try {
        this.putBack(folder)
      } catch (error) {
        console.error((error as Error).message)
      }
    }
  }

  private sentTheme(sent: unknown): Theme {
    const read = readTheme(sent)
    if ('problems' in read) {
      const problems = read.problems.map(({ message }) => message).join(' ')
      throw new Error(`This is not a theme Etlo can keep. ${problems}`)
    }
    if (isBuiltInTheme(read.theme.id)) {
      throw new Error(
        `"${read.theme.id}" is a built-in theme, which can't be changed. Duplicate it and change the copy.`,
      )
    }
    return read.theme
  }

  private savedOver(theme: Theme): KeepRecord['replaced'] {
    const folder = this.themeFolders().find((name) => name.toLowerCase() === theme.id)
    if (folder === undefined) return undefined
    const read = this.read(folder)
    if ('problems' in read) {
      throw new Error(
        `Nothing was kept: the theme folder "${folder}" holds no theme Etlo can read, and keeping ${theme.name} would replace what is in it. Fix or delete that theme in Settings, under Appearance, then press Keep again.`,
      )
    }
    const stays = themeImages(theme)
    const dropped = themeImages(read.theme).filter((name) => !stays.includes(name))
    const pictures = Object.fromEntries(
      dropped.map((name) => [name, new Uint8Array(readFileSync(join(this.folder, theme.id, name)))]),
    )
    return { theme: read.theme, pictures }
  }

  image(id: unknown, appearance: unknown): string | null {
    if (appearance !== 'light' && appearance !== 'dark') return null
    const theme = this.readOwn(id)
    const name = theme?.[appearance as ThemeAppearance]?.backdrop?.image
    if (!theme || !name) return null
    const bytes = readFileSync(join(this.folder, theme.id, name))
    const problem = backdropImageProblem(name, bytes)
    if (problem) throw new Error(problem)
    return `data:${backdropImageMedia(name)};base64,${bytes.toString('base64')}`
  }

  duplicate(id: unknown): Theme {
    const source = BUILT_IN_THEMES.find((theme) => theme.id === id) ?? this.readOwn(id)
    if (!source) throw new Error(`There is no theme ${JSON.stringify(id)} to duplicate.`)
    return this.save(this.copyOf(source), this.imagesOf(source))
  }

  delete(folder: unknown) {
    rmSync(this.listed(folder, 'delete'), { recursive: true, force: true })
  }

  folderOf(folder: unknown): string {
    return this.listed(folder, 'open')
  }

  export(id: unknown): ThemeExport {
    if (typeof id === 'string' && isBuiltInTheme(id)) {
      throw new Error(
        `"${id}" is a built-in theme, which every copy of Etlo has. Duplicate it to have one of your own to export.`,
      )
    }
    const theme = this.readOwn(id)
    if (!theme) throw new Error(`There is no theme ${JSON.stringify(id)} of your own to export.`)
    return { theme, text: themeFileText(theme, this.imagesOf(theme)) }
  }

  offerFile(path: string): ThemeImport {
    let file: string
    try {
      file = readUpTo(path, THEME_FILE_LIMIT + 1)
    } catch (error) {
      throw new Error(`Couldn't read ${path} (${(error as Error).message}). Pick the file again.`, {
        cause: error,
      })
    }
    const { theme } = this.readImport(file)
    return { file, theme, existing: this.existing(theme.id) }
  }

  import(file: unknown, choice: unknown): Theme {
    const { theme, files } = this.readImport(file)
    if (choice === 'replace' || !this.existing(theme.id)) return this.save(theme, files)
    return this.save(this.copyOf(theme), files)
  }

  watch(listener: () => void): () => void {
    mkdirSync(this.folder, { recursive: true })
    let settling: ReturnType<typeof setTimeout> | undefined
    const watcher = watch(this.folder, { recursive: true }, () => {
      clearTimeout(settling)
      settling = setTimeout(listener, SETTLE_MS)
    })
    watcher.on('error', (error) => {
      console.error(
        `Stopped following hand edits to ${this.folder} (${error.message}); restart the app to follow them again.`,
      )
    })
    return () => {
      clearTimeout(settling)
      watcher.close()
    }
  }

  private readImport(file: unknown): { theme: Theme; files: ThemeFiles } {
    if (typeof file !== 'string') {
      throw new Error(
        "This file can't be imported: what arrived is not the text of an exported theme. Import the file again.",
      )
    }
    const read = readThemeFile(file)
    if ('problems' in read) {
      throw new Error(`This file can't be imported. ${read.problems.map(({ message }) => message).join(' ')}`)
    }
    return read
  }

  private imagesOf(theme: Theme): ThemeFiles {
    if (isBuiltInTheme(theme.id)) return {}
    return Object.fromEntries(
      themeImages(theme).map((name) => [
        name,
        new Uint8Array(readFileSync(join(this.folder, theme.id, name))),
      ]),
    )
  }

  // macOS: its disk finds a folder by its name whatever its case, and so does the store.
  private existing(id: string): ExistingTheme | undefined {
    const builtIn = BUILT_IN_THEMES.find((theme) => theme.id === id)
    if (builtIn) return { name: builtIn.name, builtIn: true }
    const own = this.state().themes.find((theme) => theme.id === id)
    if (own) return { name: own.name, builtIn: false }
    const folder = this.themeFolders().find((name) => name.toLowerCase() === id)
    return folder === undefined ? undefined : { name: folder, builtIn: false }
  }

  private copyOf(source: Theme): Theme {
    const taken = new Set(this.themeFolders().map((folder) => folder.toLowerCase()))
    for (let copy = 1; ; copy++) {
      const suffix = copy === 1 ? 'copy' : `copy ${copy}`
      const slug = suffix.replace(' ', '-')
      const stem = source.id.slice(0, ID_LENGTH - slug.length - 1).replace(/-$/, '')
      const copyId = `${stem}-${slug}`
      if (taken.has(copyId) || isBuiltInTheme(copyId)) continue
      const name = `${source.name.slice(0, NAME_LENGTH - suffix.length - 1).trimEnd()} ${suffix}`
      return { ...source, id: copyId, name }
    }
  }

  private listed(folder: unknown, verb: string): string {
    if (typeof folder === 'string' && isBuiltInTheme(folder)) {
      throw new Error(
        `"${folder}" is a built-in theme, which has no folder to ${verb}. Duplicate it to have one of your own.`,
      )
    }
    if (typeof folder !== 'string' || !this.themeFolders().includes(folder)) {
      if (typeof folder === 'string' && isThemeId(folder)) this.refuseLink(folder)
      throw new Error(`There is no theme folder ${JSON.stringify(folder)} to ${verb}.`)
    }
    return join(this.folder, folder)
  }

  private refuseLink(folder: string) {
    if (!lstatSync(join(this.folder, folder), { throwIfNoEntry: false })?.isSymbolicLink()) return
    throw new Error(
      `The theme folder "${folder}" is a link to another folder, and Etlo changes nothing through a link. Replace it with a real folder, then try again.`,
    )
  }

  private choices(): ThemeChoices {
    const path = join(this.dataFolder, CHOICES_FILE)
    let text: string | undefined
    try {
      text = readFileSync(path, 'utf8')
    } catch {}
    if (text !== undefined) {
      removeOldChoices(this.dataFolder)
      try {
        return themeChoicesFrom(JSON.parse(text))
      } catch {
        return DEFAULT_CHOICES
      }
    }
    const old = readOldChoices(this.dataFolder)
    if (!old) return DEFAULT_CHOICES
    try {
      this.setChoices(old)
      removeOldChoices(this.dataFolder)
    } catch (error) {
      console.error(
        `Couldn't carry the appearance and themes over to ${path} (${(error as Error).message}); the next start tries again.`,
      )
    }
    return old
  }

  private readOwn(id: unknown): Theme | undefined {
    if (typeof id !== 'string' || !isThemeId(id)) return undefined
    const entry = lstatSync(join(this.folder, id), { throwIfNoEntry: false })
    if (!entry?.isDirectory()) return undefined
    const read = this.read(id)
    return 'theme' in read && read.theme.id === id ? read.theme : undefined
  }

  private themeFolders(): string[] {
    try {
      return readdirSync(this.folder, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
    } catch {
      return []
    }
  }

  private read(folder: string) {
    return readThemeFolder(this.folder, folder)
  }
}
