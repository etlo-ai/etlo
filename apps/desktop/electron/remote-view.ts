import { BrowserWindow, dialog, shell, WebContentsView, type WebContents } from 'electron'
import { probeRemoteEngine } from './engine-probe'
import { remoteNavigation, remoteWebPreferences } from './remote-shell'
import type { RemoteLook } from './remote-theme'

interface Shown {
  url: string
  view: WebContentsView
  detach: () => void
}

interface RemoteViewsOptions {
  onChange: () => void
  look: () => RemoteLook
}

// Electron: a navigation to a scheme the app doesn't handle asks for openExternal, so refusing it keeps the
// disconnect sentinel and any other unknown scheme from the OS.
const REMOTE_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write'])

// Electron: its own isolated world is 999; one like this shares the page's DOM and none of its scripts.
const SHELL_WORLD = 1009

function appearanceScript(dark: boolean) {
  return `(() => {
  const root = document.documentElement
  const keep = () => { if (root.classList.contains('dark') !== ${dark}) root.classList.toggle('dark', ${dark}) }
  globalThis.etloShellAppearance?.disconnect()
  globalThis.etloShellAppearance = new MutationObserver(keep)
  globalThis.etloShellAppearance.observe(root, { attributes: true, attributeFilter: ['class'] })
  keep()
})()`
}

export class RemoteViews {
  private readonly shown = new Map<BrowserWindow, Shown>()
  private readonly painted = new WeakMap<WebContents, string>()

  constructor(private readonly options: RemoteViewsOptions) {}

  async show(window: BrowserWindow, url: string, background: string) {
    const current = this.shown.get(window)
    if (current?.url === url) {
      current.view.webContents.focus()
      return
    }
    await probeRemoteEngine(url)
    const view = this.createView(window, url, background)
    await this.load(view, url)
    if (window.isDestroyed()) {
      view.webContents.close()
      return
    }
    this.hide(window)
    this.attach(window, url, view)
    this.options.onChange()
  }

  hide(window: BrowserWindow) {
    const current = this.shown.get(window)
    if (!current) return
    this.shown.delete(window)
    current.detach()
    window.contentView.removeChildView(current.view)
    current.view.webContents.close()
    window.webContents.focus()
    this.options.onChange()
  }

  showing(window: BrowserWindow) {
    return this.shown.has(window)
  }

  visibleContents(window: BrowserWindow) {
    return this.shown.get(window)?.view.webContents ?? window.webContents
  }

  setBackground(color: string) {
    for (const { view } of this.shown.values()) view.setBackgroundColor(color)
  }

  repaint() {
    for (const { view } of this.shown.values()) void this.paint(view.webContents)
  }

  private async paint(contents: WebContents) {
    const { css, dark } = this.options.look()
    try {
      const key = await contents.insertCSS(css, { cssOrigin: 'user' })
      const last = this.painted.get(contents)
      this.painted.set(contents, key)
      await contents.executeJavaScriptInIsolatedWorld(SHELL_WORLD, [{ code: appearanceScript(dark) }])
      // Electron: an inserted stylesheet goes with its document, so a key from a replaced one has nothing to remove.
      if (last) await contents.removeInsertedCSS(last).catch(() => {})
    } catch (error) {
      if (!contents.isDestroyed()) console.error('Could not draw the theme in a remote engine’s page:', error)
    }
  }

  private createView(window: BrowserWindow, url: string, background: string) {
    const view = new WebContentsView({ webPreferences: remoteWebPreferences(url) })
    view.setBackgroundColor(background)
    // Electron: dom-ready comes once each document is parsed, before its load completes, and a new document holds
    // none of the last one's inserted stylesheets.
    view.webContents.on('dom-ready', () => {
      this.painted.delete(view.webContents)
      void this.paint(view.webContents)
    })
    const { session } = view.webContents
    session.setPermissionRequestHandler((_contents, permission, callback) =>
      callback(REMOTE_PERMISSIONS.has(permission)),
    )
    session.setPermissionCheckHandler((_contents, permission) => REMOTE_PERMISSIONS.has(permission))
    this.guard(window, view, new URL(url).origin)
    return view
  }

  // Electron: will-navigate sees only the navigations the page starts; a server redirect raises will-redirect.
  private guard(window: BrowserWindow, view: WebContentsView, origin: string) {
    const contents = view.webContents
    contents.setWindowOpenHandler(({ url: target }) => {
      this.divert(window, view, target, origin)
      return { action: 'deny' }
    })
    contents.on('will-navigate', (event) => {
      if (remoteNavigation(event.url, origin) === 'stay') return
      event.preventDefault()
      this.divert(window, view, event.url, origin)
    })
    contents.on('will-redirect', (event) => {
      if (remoteNavigation(event.url, origin) === 'stay') return
      event.preventDefault()
      if (event.isMainFrame) this.divert(window, view, event.url, origin)
    })
    contents.on('will-frame-navigate', (event) => {
      if (event.isMainFrame) return
      if (remoteNavigation(event.url, origin) !== 'stay') event.preventDefault()
    })
  }

  private divert(window: BrowserWindow, view: WebContentsView, target: string, origin: string) {
    const decision = remoteNavigation(target, origin)
    if (decision === 'browser') void shell.openExternal(target)
    if (decision === 'disconnect' && this.shown.get(window)?.view === view) this.hide(window)
  }

  private async load(view: WebContentsView, url: string) {
    try {
      await view.webContents.loadURL(`${url}/`)
    } catch (error) {
      view.webContents.close()
      throw new Error(`Could not load ${url}: ${(error as Error).message}`, { cause: error })
    }
  }

  private attach(window: BrowserWindow, url: string, view: WebContentsView) {
    const layout = () => {
      const [width = 0, height = 0] = window.getContentSize()
      view.setBounds({ x: 0, y: 0, width, height })
    }
    const focus = () => view.webContents.focus()
    // Electron: closing a window does not close its child views' webContents.
    const closed = () => {
      this.shown.delete(window)
      if (!view.webContents.isDestroyed()) view.webContents.close()
      this.options.onChange()
    }
    window.on('resize', layout)
    window.on('focus', focus)
    window.once('closed', closed)
    const detach = () => {
      window.off('resize', layout)
      window.off('focus', focus)
      window.off('closed', closed)
    }
    this.shown.set(window, { url, view, detach })
    void this.paint(view.webContents)
    this.watchFailures(window, view, url)
    layout()
    window.contentView.addChildView(view)
    view.webContents.focus()
  }

  private watchFailures(window: BrowserWindow, view: WebContentsView, url: string) {
    const contents = view.webContents
    const lost = (reason: string) => {
      if (this.shown.get(window)?.view !== view) return
      this.hide(window)
      void dialog.showMessageBox(window, {
        type: 'warning',
        message: `Lost the connection to ${new URL(url).host}`,
        detail: `${reason}. Connect again from Settings > Sharing once the engine is reachable.`,
      })
    }
    // Electron: did-fail-load leaves out cancelled navigations (ERR_ABORTED).
    contents.on('did-fail-load', (_event, _code, description, _validatedUrl, mainFrame) => {
      if (mainFrame) lost(description)
    })
    contents.on('render-process-gone', (_event, details) => lost(`The page stopped (${details.reason})`))
  }
}
