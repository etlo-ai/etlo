import { BrowserWindow, screen, type WebContentsView } from 'electron'

const DONE_URL = 'https://etlo.invalid/done'

const BAR_HEIGHT = 44

// Electron: a partition without persist: is kept in memory only.
const BAR_PARTITION = 'scraper-sign-in-bar'

const MIN_WIDTH = 480

export type SiteWindowMode = 'sign-in' | 'watch'

function barPage(mode: SiteWindowMode) {
  const text =
    mode === 'sign-in'
      ? 'Sign in to the site below as you always do. Etlo keeps only the session, never your password.'
      : "Etlo's agent is looking at this site. It only reads: it types nothing and submits no form."
  const done = mode === 'sign-in' ? `<a href="${DONE_URL}">Done</a>` : ''
  return `<!doctype html>
<meta charset="utf-8">
<style>
  :root { color-scheme: light dark; font: 13px system-ui, sans-serif; }
  body { margin: 0; height: ${BAR_HEIGHT}px; display: flex; align-items: center; gap: 12px; padding: 0 12px;
    box-sizing: border-box; background: Canvas; color: CanvasText; border-bottom: 1px solid GrayText; }
  span { flex: 1; }
  a { padding: 6px 14px; border-radius: 6px; background: AccentColor; color: AccentColorText; text-decoration: none; }
</style>
<span>${text}</span>
${done}`
}

function besideBounds(beside: BrowserWindow | null) {
  if (!beside) return { width: 1024, height: 760 }
  const app = beside.getBounds()
  const area = screen.getDisplayMatching(app).workArea
  const room = area.x + area.width - (app.x + app.width)
  if (room >= MIN_WIDTH) return { x: app.x + app.width, y: app.y, width: room, height: app.height }
  const width = Math.max(MIN_WIDTH, Math.round(app.width / 2))
  return { x: app.x + app.width - width, y: app.y, width, height: app.height }
}

export class SignInWindow {
  private readonly window: BrowserWindow
  private finished = Promise.withResolvers<void>()

  constructor(
    private readonly view: WebContentsView,
    title: string,
    mode: SiteWindowMode = 'sign-in',
  ) {
    const beside = mode === 'watch' ? BrowserWindow.getFocusedWindow() : null
    this.window = new BrowserWindow({
      ...besideBounds(beside),
      title,
      webPreferences: {
        partition: BAR_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    const bar = this.window.webContents
    bar.setWindowOpenHandler(() => ({ action: 'deny' }))
    bar.on('will-navigate', (event, url) => {
      event.preventDefault()
      if (url === DONE_URL) this.finished.resolve()
    })
    this.showBar(mode)
    this.window.contentView.addChildView(view)
    this.layout()
    this.window.on('resize', () => this.layout())
    this.window.on('closed', () => this.finished.resolve())
  }

  get done() {
    return this.finished.promise
  }

  signIn() {
    this.finished = Promise.withResolvers<void>()
    if (this.window.isDestroyed()) {
      this.finished.resolve()
      return
    }
    this.showBar('sign-in')
    this.window.focus()
  }

  watch() {
    if (!this.window.isDestroyed()) this.showBar('watch')
  }

  get closed() {
    return this.window.isDestroyed()
  }

  finish() {
    if (!this.window.isDestroyed()) {
      this.window.contentView.removeChildView(this.view)
      this.window.close()
    }
    this.finished.resolve()
  }

  private showBar(mode: SiteWindowMode) {
    void this.window.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(barPage(mode))}`)
  }

  private layout() {
    const { width, height } = this.window.getContentBounds()
    this.view.setBounds({ x: 0, y: BAR_HEIGHT, width, height: Math.max(0, height - BAR_HEIGHT) })
  }
}
