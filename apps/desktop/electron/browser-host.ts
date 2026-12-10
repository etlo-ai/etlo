import type { ExtractedPage, SelectorExtraction } from '@etlo/connector-sdk'
import { errorMessage } from '@etlo/connector-sdk/redact'
import {
  browserRefusal,
  errorMaskedBySession,
  maskedBySession,
  rulesWhileReading,
  type BrowserRequest,
  type BrowserRules,
} from '@etlo/connector-sdk/network'
import { extractFrom } from '@etlo/connector-sdk/page-extraction'
import {
  clickTargetIn,
  pageTextOf,
  type ClickTarget,
  type PageText,
} from '@etlo/connector-sdk/page-inspection'
import type {
  BrowserHost,
  CapturedRequest,
  HostSessionOptions,
  InPageRequest,
  InPageResponse,
  NetworkRules,
  ScrolledPage,
} from '@etlo/engine'
import { session as sessions, WebContentsView, type Session } from 'electron'
import { RequestCapture } from './request-capture'
import { ScraperProxy } from './scraper-proxy'
import { SignInWindow } from './sign-in-window'

interface OpenSession {
  view: WebContentsView
  browserSession: Session
  proxy: ScraperProxy
  rules: NetworkRules
  stream: string | null
  refusal: string | null
  visit: { url: string; status: number } | null
  window: SignInWindow | null
  signingIn: boolean
  sync: boolean
  capture: RequestCapture | null
}

// Electron: an isolated world shares the page's DOM and none of its scripts, so nothing the page patched runs here.
const REQUEST_WORLD = 1001

const LOCAL_SCHEMES = new Set(['data:', 'blob:', 'about:'])

const NETWORK_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:'])

const HEADLESS_SKIPPED_RESOURCES = new Set(['image', 'media', 'font'])

function partitionFor(partition: string) {
  return `persist:scraper-${partition.replace(/[^a-z0-9_-]/gi, '-')}`
}

function refusalOf(rules: BrowserRules, request: BrowserRequest) {
  const { url } = request
  if (LOCAL_SCHEMES.has(url.protocol)) return null
  if (!NETWORK_SCHEMES.has(url.protocol)) {
    return `${url.protocol} addresses can't be loaded in the scraper's browser`
  }
  return browserRefusal(rules, request)
}

const pageLoad = (url: URL): BrowserRequest => ({ url, method: 'GET', script: false })

const shown = (url: URL) => `${url.origin}${url.pathname}`

const rulesNow = (open: Pick<OpenSession, 'rules' | 'stream'>) => rulesWhileReading(open.rules, open.stream)

function inPageFetch(url: string, request: InPageRequest) {
  const init = {
    method: request.method,
    headers: request.headers,
    body: request.body,
    credentials: 'include',
  }
  return `(async () => {
    const response = await fetch(${JSON.stringify(url)}, ${JSON.stringify(init)})
    const headers = {}
    response.headers.forEach((value, name) => { headers[name] = value })
    return { url: response.url, status: response.status, headers, body: await response.text() }
  })()`
}

const IN_PAGE_STORAGE = `(() => {
  const values = []
  for (const storage of [window.localStorage, window.sessionStorage]) {
    try {
      for (let i = 0; i < storage.length; i++) values.push(storage.getItem(storage.key(i)) || '')
    } catch {}
  }
  return values
})()`

// Electron: a view no window has shown has no size of its own.
const HIDDEN_PAGE = { width: 1280, height: 800 }

const SETTLE_MS = 1000

function inPageClick(selector: string) {
  return `(() => {
    const selector = ${JSON.stringify(selector)}
    const target = (${clickTargetIn.toString()})(document, selector, location.href)
    if ('control' in target) document.querySelector(selector).closest('button, [role=button], input').click()
    return target
  })()`
}

function inPageScroll() {
  return `(async () => {
    window.scrollBy(0, window.innerHeight)
    await new Promise((resolve) => setTimeout(resolve, ${SETTLE_MS}))
    const page = document.scrollingElement || document.documentElement
    const top = Math.round(page.scrollTop)
    return { top, height: page.scrollHeight, atEnd: top + window.innerHeight >= page.scrollHeight - 2 }
  })()`
}

function inPageRead(selector: string | undefined, limit: number) {
  return `(${pageTextOf.toString()})(document, ${JSON.stringify(selector)}, ${limit})`
}

function inPageExtraction(extraction: SelectorExtraction) {
  return `(async () => {
    const extraction = ${JSON.stringify(extraction)}
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    if (extraction.waitFor !== undefined && !document.querySelector(extraction.waitFor)) {
      if (extraction.waitMs <= 0) return { waited: true }
      const found = await new Promise((resolve) => {
        const check = () => {
          if (!document.querySelector(extraction.waitFor)) return false
          observer.disconnect()
          clearTimeout(timer)
          resolve(true)
          return true
        }
        const observer = new MutationObserver(check)
        const timer = setTimeout(() => {
          observer.disconnect()
          resolve(Boolean(document.querySelector(extraction.waitFor)))
        }, extraction.waitMs)
        observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true })
        check()
      })
      if (!found) return { waited: true }
    }
    const itemCount = () => (extraction.items ? document.querySelectorAll(extraction.items).length : 0)
    if (extraction.loadMore && extraction.items) {
      for (let i = 0; i < extraction.loadMore.maxClicks; i++) {
        const node = document.querySelector(extraction.loadMore.selector)
        const control = node && node.closest('button, [role=button]')
        if (!control || control.closest('form') || control.disabled || control.getAttribute('aria-disabled') === 'true') break
        const before = itemCount()
        control.click()
        await sleep(extraction.loadMore.settleMs)
        if (itemCount() <= before) break
      }
    } else if (extraction.scroll && extraction.items) {
      const scroller = document.scrollingElement || document.documentElement
      for (let i = 0; i < extraction.scroll.maxScrolls; i++) {
        const beforeCount = itemCount()
        const beforeHeight = scroller.scrollHeight
        window.scrollTo(0, beforeHeight)
        await sleep(extraction.scroll.settleMs)
        if (itemCount() <= beforeCount && scroller.scrollHeight <= beforeHeight) break
      }
    }
    return { page: (${extractFrom.toString()})(document, extraction, location.href) }
  })()`
}

export class ElectronBrowserHost implements BrowserHost {
  private readonly sessions = new Map<string, OpenSession>()

  async open(id: string, { partition, rules, sync = false }: HostSessionOptions) {
    const browserSession = sessions.fromPartition(partitionFor(partition))
    const signingIn = () => Boolean(this.sessions.get(id)?.signingIn)
    const current = () => rulesNow(this.sessions.get(id) ?? { rules, stream: null })
    const proxy = await ScraperProxy.start(current, (reason) => this.refused(id, reason), signingIn)
    const view = new WebContentsView({
      webPreferences: {
        session: browserSession,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // Electron: a hidden view is throttled like a background tab while backgroundThrottling is on.
        backgroundThrottling: false,
      },
    })
    view.setBounds({ x: 0, y: 0, ...HIDDEN_PAGE })
    const capture = sync ? null : await RequestCapture.attach(view.webContents)
    this.sessions.set(id, {
      view,
      browserSession,
      proxy,
      rules,
      stream: null,
      refusal: null,
      visit: null,
      window: null,
      signingIn: false,
      sync,
      capture,
    })
    try {
      // Chromium: loopback bypasses a proxy unless the rules say <-loopback>, and the proxy is what refuses it.
      await browserSession.setProxy({
        mode: 'fixed_servers',
        proxyRules: `127.0.0.1:${proxy.port}`,
        proxyBypassRules: '<-loopback>',
      })
      // Electron: setProxy leaves pooled connections open, and they would carry on past the new proxy.
      await browserSession.closeAllConnections()
    } catch (error) {
      await this.close(id)
      throw error
    }
    this.guardSession(id, browserSession, current)
    this.guardPage(id, view)
  }

  async readStream(id: string, stream: string | null) {
    this.session(id).stream = stream
  }

  async navigate(id: string, url: string) {
    const open = this.session(id)
    return this.masked(open, () => this.load(open, url))
  }

  private async load(open: OpenSession, url: string) {
    const target = new URL(url)
    const refusal = refusalOf(rulesNow(open), pageLoad(target))
    if (refusal) throw new Error(refusal)
    open.refusal = null
    open.visit = null
    open.capture?.clear()
    try {
      await open.view.webContents.loadURL(target.href)
    } catch (error) {
      throw new Error(open.refusal ?? `Couldn't load ${shown(target)}: ${errorMessage(error)}`, {
        cause: error,
      })
    }
    if (!open.visit) throw new Error(`${shown(target)} loaded no page`)
    return open.visit
  }

  async fetch(id: string, request: InPageRequest): Promise<InPageResponse> {
    const open = this.session(id)
    return this.masked(open, () => this.fetchInPage(open, request))
  }

  private async fetchInPage(open: OpenSession, request: InPageRequest): Promise<InPageResponse> {
    if (!open.visit) {
      throw new Error('No page has loaded in this session: navigate before sending from inside it')
    }
    const target = new URL(request.url, open.visit.url)
    const method = request.method.toUpperCase()
    const refusal = refusalOf(rulesNow(open), { url: target, method, script: false })
    if (refusal) throw new Error(refusal)
    open.refusal = null
    try {
      const code = inPageFetch(target.href, request)
      return (await open.view.webContents.executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [
        { code },
      ])) as InPageResponse
    } catch (error) {
      const reason =
        open.refusal ?? `The request to ${shown(target)} failed inside the page: ${errorMessage(error)}`
      throw new Error(reason, { cause: error })
    }
  }

  async signIn(id: string, url: string) {
    const open = this.session(id)
    return this.masked(open, async () => {
      const existing = open.window !== null && !open.window.closed ? open.window : null
      const window = existing ?? new SignInWindow(open.view, `Sign in: ${new URL(url).host}`)
      if (existing) window.signIn()
      open.window = window
      open.signingIn = true
      await this.load(open, url).catch(() => {})
      await window.done
      open.signingIn = false
      if (existing) {
        window.watch()
      } else {
        window.finish()
        open.window = null
      }
      const shown = open.view.webContents.getURL()
      return { url: shown || url, status: open.visit?.status ?? 0 }
    })
  }

  async show(id: string) {
    const open = this.session(id)
    if (open.window && !open.window.closed) return
    open.window = new SignInWindow(open.view, "Etlo's agent is looking at this site", 'watch')
  }

  async requests(id: string): Promise<CapturedRequest[]> {
    const open = this.session(id)
    return this.masked(open, async () => open.capture?.requests() ?? [])
  }

  async responseBody(id: string, request: string) {
    const open = this.session(id)
    return this.masked(open, () => {
      if (!open.capture) throw new Error('Request capture is not enabled on this session')
      return open.capture.body(request)
    })
  }

  async click(id: string, selector: string) {
    const open = this.session(id)
    return this.masked(open, async () => {
      const visit = this.visitOf(open)
      const target = (await open.view.webContents.executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [
        { code: inPageClick(selector) },
      ])) as ClickTarget
      if ('refused' in target) throw new Error(target.refused)
      if ('link' in target) return this.load(open, target.link)
      await new Promise((resolve) => setTimeout(resolve, SETTLE_MS))
      return open.visit ?? visit
    })
  }

  async scroll(id: string): Promise<ScrolledPage> {
    const open = this.session(id)
    this.visitOf(open)
    return (await open.view.webContents.executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [
      { code: inPageScroll() },
    ])) as ScrolledPage
  }

  async read(id: string, selector: string | undefined, limit: number): Promise<PageText> {
    const open = this.session(id)
    return this.maskedRead(open, async () => {
      this.visitOf(open)
      return (await open.view.webContents.executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [
        { code: inPageRead(selector, limit) },
      ])) as PageText
    })
  }

  async handOver(from: string, to: string) {
    const source = sessions.fromPartition(partitionFor(from))
    const target = sessions.fromPartition(partitionFor(to))
    for (const cookie of await source.cookies.get({})) {
      if (cookie.domain === undefined) continue
      const host = cookie.domain.replace(/^\./, '')
      const url = `${cookie.secure ? 'https' : 'http'}://${host}${cookie.path ?? '/'}`
      await target.cookies.set({
        url,
        name: cookie.name,
        value: cookie.value,
        ...(cookie.hostOnly ? {} : { domain: cookie.domain }),
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
        ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
      })
    }
    await this.forget(from)
  }

  private visitOf(open: OpenSession) {
    if (!open.visit) throw new Error('No page has loaded in this session: open one first')
    return open.visit
  }

  async extract(id: string, extraction: SelectorExtraction): Promise<ExtractedPage> {
    const open = this.session(id)
    return this.maskedRead(open, () => this.extractInPage(open, extraction))
  }

  private async extractInPage(open: OpenSession, extraction: SelectorExtraction): Promise<ExtractedPage> {
    if (!open.visit) throw new Error('No page has loaded in this session: navigate before reading it')
    const read = (await open.view.webContents.executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [
      { code: inPageExtraction(extraction) },
    ])) as { page: ExtractedPage } | { waited: true }
    if ('page' in read) return read.page
    const seconds = extraction.waitMs / 1000
    throw new Error(
      `${open.visit.url} never showed ${extraction.waitFor} within ${seconds} s: the site may have changed ` +
        "its layout; check the stream's page.waitFor against the page",
    )
  }

  async close(id: string) {
    const open = this.sessions.get(id)
    if (!open) return
    this.sessions.delete(id)
    open.window?.finish()
    open.capture?.detach()
    if (!open.view.webContents.isDestroyed()) open.view.webContents.close()
    await open.proxy.close()
  }

  async forget(partition: string) {
    const forgotten = sessions.fromPartition(partitionFor(partition))
    await forgotten.clearStorageData()
    await forgotten.clearCache()
    await forgotten.clearAuthCache()
  }

  async closeAll() {
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)))
  }

  private async maskedRead<T>(open: OpenSession, work: () => Promise<T>): Promise<T> {
    let result: T
    try {
      result = await work()
    } catch (error) {
      throw errorMaskedBySession(error, await this.keptValues(open))
    }
    return maskedBySession(result, await this.keptValues(open))
  }

  private async masked<T>(open: OpenSession, work: () => Promise<T>): Promise<T> {
    const before = await this.keptValues(open)
    const kept = async () => [...before, ...(await this.keptValues(open))]
    let result: T
    try {
      result = await work()
    } catch (error) {
      throw errorMaskedBySession(error, await kept())
    }
    return maskedBySession(result, await kept())
  }

  private async keptValues(open: OpenSession) {
    const cookies = (await open.browserSession.cookies.get({})).map((cookie) => cookie.value)
    if (!open.visit || open.view.webContents.isDestroyed()) return cookies
    const stored = await open.view.webContents
      .executeJavaScriptInIsolatedWorld(REQUEST_WORLD, [{ code: IN_PAGE_STORAGE }])
      .catch(() => [])
    return [...cookies, ...(stored as string[])]
  }

  private session(id: string) {
    const open = this.sessions.get(id)
    if (!open) throw new Error(`No session ${id} is open in the browser host`)
    return open
  }

  private refused(id: string, reason: string, url?: string) {
    const open = this.sessions.get(id)
    if (!open) return
    open.refusal = reason
    if (url) open.capture?.refused(url, reason)
  }

  // Electron: onBeforeRequest has no request headers, so a CORS preflight's Access-Control-Request-Method
  // is read in onBeforeSendHeaders.
  private guardSession(id: string, browserSession: Session, rules: () => BrowserRules) {
    const requestOf = (url: string, method: string, script: boolean, preflightOf?: string) => {
      if (!URL.canParse(url)) return null
      const signingIn = Boolean(this.sessions.get(id)?.signingIn)
      const request: BrowserRequest = { url: new URL(url), method: method.toUpperCase(), script, signingIn }
      if (preflightOf !== undefined) request.preflightOf = preflightOf
      return request
    }
    const decide = (url: string, request: BrowserRequest | null) => {
      const refusal = request ? refusalOf(rules(), request) : `${url} isn't an address`
      if (refusal) this.refused(id, refusal, url)
      return refusal !== null
    }
    browserSession.webRequest.onBeforeRequest((details, callback) => {
      const open = this.sessions.get(id)
      if (
        open?.sync &&
        !open.signingIn &&
        open.window === null &&
        HEADLESS_SKIPPED_RESOURCES.has(details.resourceType)
      ) {
        callback({ cancel: true })
        return
      }
      const preflight = details.method.toUpperCase() === 'OPTIONS'
      const request = requestOf(
        details.url,
        details.method,
        details.resourceType === 'script',
        preflight ? 'GET' : undefined,
      )
      callback({ cancel: decide(details.url, request) })
    })
    browserSession.webRequest.onBeforeSendHeaders((details, callback) => {
      if (details.method.toUpperCase() !== 'OPTIONS') {
        callback({ requestHeaders: details.requestHeaders })
        return
      }
      const asked = Object.entries(details.requestHeaders).find(
        ([name]) => name.toLowerCase() === 'access-control-request-method',
      )?.[1]
      const request = requestOf(details.url, details.method, false, asked)
      callback({ cancel: decide(details.url, request), requestHeaders: details.requestHeaders })
    })
    browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    browserSession.setPermissionCheckHandler(() => false)
    browserSession.on('will-download', (event) => event.preventDefault())
  }

  private guardPage(id: string, view: WebContentsView) {
    const contents = view.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
    contents.on('did-navigate', (_event, url, status) => {
      const open = this.sessions.get(id)
      if (open) open.visit = { url, status }
    })
  }
}
