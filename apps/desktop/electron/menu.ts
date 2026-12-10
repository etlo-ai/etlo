import {
  BrowserWindow,
  Menu,
  type BaseWindow,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron'
interface ThemeMenuEntry<T> {
  label: string
  choices: T
}

interface AppMenuDeps<T> {
  disconnectItemId: string
  themeMenuItemIds: readonly string[]
  disconnectRemote: (window: BrowserWindow) => void
  visibleContents: (window: BaseWindow | undefined) => WebContents | undefined
  themeMenuEntries: () => readonly ThemeMenuEntry<T>[]
  setThemeChoices: (choices: T) => void
  openLogsFolder: () => void
}

const CLOSE_WINDOW: MenuItemConstructorOptions = {
  label: 'Close Window',
  accelerator: 'Shift+CmdOrCtrl+W',
  role: 'close',
}

function fileMenu<T>(deps: AppMenuDeps<T>): MenuItemConstructorOptions {
  return {
    label: 'File',
    submenu: [
      {
        id: deps.disconnectItemId,
        label: 'Disconnect from Remote Engine',
        accelerator: 'CmdOrCtrl+Shift+D',
        enabled: false,
        click: (_item, window) => {
          if (window instanceof BrowserWindow) deps.disconnectRemote(window)
        },
      },
      { type: 'separator' },
      process.platform === 'darwin' ? CLOSE_WINDOW : { role: 'quit' },
    ],
  }
}

// Electron: the View menu's roles act on the window's own page, which is the hidden local app while a remote
// engine is shown, so reload, devtools and zoom act on the page the user sees.
function viewMenu<T>(deps: AppMenuDeps<T>): MenuItemConstructorOptions {
  const devToolsKey = process.platform === 'darwin' ? 'Alt+Command+I' : 'Ctrl+Shift+I'
  // Electron: its zoom roles step by half a level.
  const zoomBy = (window: BaseWindow | undefined, step: number) => {
    const contents = deps.visibleContents(window)
    if (contents) contents.zoomLevel += step
  }
  return {
    label: 'View',
    submenu: [
      {
        label: 'Reload',
        accelerator: 'CmdOrCtrl+R',
        click: (_item, window) => deps.visibleContents(window)?.reload(),
      },
      {
        label: 'Force Reload',
        accelerator: 'Shift+CmdOrCtrl+R',
        click: (_item, window) => deps.visibleContents(window)?.reloadIgnoringCache(),
      },
      {
        label: 'Toggle Developer Tools',
        accelerator: devToolsKey,
        click: (_item, window) => deps.visibleContents(window)?.toggleDevTools(),
      },
      { type: 'separator' },
      {
        label: 'Actual Size',
        accelerator: 'CmdOrCtrl+0',
        click: (_item, window) => deps.visibleContents(window)?.setZoomLevel(0),
      },
      { label: 'Zoom In', accelerator: 'CmdOrCtrl+Plus', click: (_item, window) => zoomBy(window, 0.5) },
      { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: (_item, window) => zoomBy(window, -0.5) },
      { type: 'separator' },
      ...deps.themeMenuEntries().map(({ label }, index): MenuItemConstructorOptions => ({
        id: deps.themeMenuItemIds[index],
        label,
        click: () => {
          const entry = deps.themeMenuEntries()[index]
          if (entry) deps.setThemeChoices(entry.choices)
        },
      })),
      { type: 'separator' },
      { role: 'togglefullscreen' },
    ],
  }
}

function windowMenu(): MenuItemConstructorOptions {
  if (process.platform === 'darwin') return { role: 'windowMenu' }
  return {
    label: 'Window',
    submenu: [{ role: 'minimize' }, CLOSE_WINDOW],
  }
}

export function buildAppMenu<T>(deps: AppMenuDeps<T>): Menu {
  const template: MenuItemConstructorOptions[] = [
    fileMenu(deps),
    { role: 'editMenu' },
    viewMenu(deps),
    windowMenu(),
    {
      role: 'help',
      submenu: [{ label: 'Open Logs Folder', click: deps.openLogsFolder }],
    },
  ]
  if (process.platform === 'darwin') template.unshift({ role: 'appMenu' })
  return Menu.buildFromTemplate(template)
}
