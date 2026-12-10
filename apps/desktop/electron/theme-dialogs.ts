import { app, type BrowserWindow, dialog } from 'electron'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { THEME_FILE_EXTENSION } from '@etlo/theme'
import type { ThemeStore } from './theme-store'

const THEME_FILES = { name: 'Etlo themes', extensions: [THEME_FILE_EXTENSION] }

export async function exportTheme(store: ThemeStore, window: BrowserWindow | null, id: unknown) {
  const { theme, text } = store.export(id)
  const options: Electron.SaveDialogOptions = {
    title: `Export ${theme.name}`,
    defaultPath: join(app.getPath('downloads'), `${theme.id}.${THEME_FILE_EXTENSION}`),
    filters: [THEME_FILES],
  }
  const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options)
  if (result.canceled || !result.filePath) return false
  writeFileSync(result.filePath, text)
  return true
}

export async function chooseThemeImport(store: ThemeStore, window: BrowserWindow | null) {
  const options: Electron.OpenDialogOptions = {
    title: 'Import a theme',
    properties: ['openFile'],
    filters: [THEME_FILES, { name: 'All files', extensions: ['*'] }],
  }
  const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
  const [path] = result.filePaths
  return result.canceled || !path ? null : store.offerFile(path)
}
