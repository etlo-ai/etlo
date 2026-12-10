import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import { clearGridlinesOverlay, runGridlinesAudit, type GridlinesResult } from './gridlines'
import { sanitizeProofUrl } from './helpers'
import { runLayoutAudit, type LayoutAuditResult } from './layout-audit'
import {
  clearUiSdkOracles,
  INSTALL_ORACLES_INIT_SCRIPT,
  readPageTelemetry,
  readUiSdkReport,
  runAutoPatternAudit,
  type ProofCspViolation,
  type ProofPatternAuditResult,
  type ProofTelemetrySnapshot,
  type ProofUiSdkReport,
} from './oracles'

interface ProofHttpError {
  status: number
  url: string
}

export interface ProofErrors {
  console: string[]
  page: string[]
  http: ProofHttpError[]
  csp: ProofCspViolation[]
}

export interface ProofCapture {
  label: string
  path: string
  bytes: number
  audit: LayoutAuditResult
}

export interface ProofInspection {
  url: string
  heading: string
  inDialog: boolean
  controls: unknown[]
  view?: unknown
}

export type ProofColorScheme = 'dark' | 'light' | 'no-preference'

export interface SessionPageOptions {
  baseUrl: string
  outDir: string
  width?: number
  height?: number
  colorScheme?: ProofColorScheme
  authMode: boolean
  nextSnapIndex?: () => number
}

export type SnapOptions =
  | { selector: string; expandScroll?: boolean; filename?: string }
  | { selector?: undefined; fullPage?: boolean; filename?: string }

export interface ProofGridlinesCapture {
  capture: ProofCapture
  report: GridlinesResult
}

export interface ProofAgentStep {
  ref: string
  action: string
  args?: unknown[]
}

export interface ProofAgentQuery {
  text?: string
  within?: string
  kind?: string
  closed?: boolean
  from?: number
}

export interface ProofPatternCheck {
  ok: boolean
  error?: string
}

export interface ProofSessionPage {
  readonly page: Page
  readonly context: BrowserContext
  readonly errors: ProofErrors
  readonly captures: ProofCapture[]
  goto: (pathOrUrl?: string, timeoutMs?: number) => Promise<void>
  settled: (timeoutMs?: number) => Promise<void>
  go: (view: Record<string, unknown>) => Promise<void>
  openSettings: (section?: string) => Promise<void>
  inspect: (scope?: string) => Promise<ProofInspection>
  snapshot: () => Promise<unknown[]>
  act: (steps: ProofAgentStep[]) => Promise<Record<string, unknown>>
  query: (options: ProofAgentQuery) => Promise<unknown>
  checkPattern: (selector: string, pattern: string) => Promise<ProofPatternCheck>
  auditPatterns: (scope?: string) => Promise<ProofPatternAuditResult>
  uiSdkReport: () => Promise<ProofUiSdkReport>
  telemetry: () => Promise<ProofTelemetrySnapshot>
  resetTelemetry: () => Promise<void>
  freezeClock: (isoTimestamp?: string) => Promise<void>
  audit: (scope?: string) => Promise<LayoutAuditResult>
  snap: (label: string, options?: SnapOptions) => Promise<ProofCapture>
  gridlines: (label: string, options?: SnapOptions) => Promise<ProofGridlinesCapture>
  clearErrors: () => void
  assertNoErrors: () => void
  diagnostics: () => Promise<string>
  close: () => Promise<void>
}

const DEFAULT_WIDTH = 1600
const DEFAULT_HEIGHT = 1000
const DEFAULT_ACTION_TIMEOUT_MS = 1_500
const DEFAULT_NAV_TIMEOUT_MS = 15_000

const INSTANT_CSS_SCRIPT = `(() => {
  const apply = () => {
    if (document.getElementById('__etlo_proof_instant')) return;
    const style = document.createElement('style');
    style.id = '__etlo_proof_instant';
    style.textContent = '*, *::before, *::after { animation-duration: 0.001ms !important; animation-delay: 0ms !important; transition-duration: 0.001ms !important; transition-delay: 0ms !important; }';
    (document.head || document.documentElement).appendChild(style);
  };
  if (document.documentElement) apply();
  else document.addEventListener('DOMContentLoaded', apply, { once: true });
})();`

function slugify(label: string): string {
  return (
    label
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/g, '-')
      .replaceAll(/^-|-$/g, '')
      .slice(0, 60) || 'snap'
  )
}

async function expandScrollContainers(
  page: Page,
  selector: string,
): Promise<{ width: number; height: number } | undefined> {
  const originalViewport = page.viewportSize()
  const neededHeight = await page.evaluate<number>(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!(root instanceof HTMLElement)) return 0;
    const restore = [];
    const unlock = (node) => {
      restore.push([node, node.style.maxHeight, node.style.height, node.style.overflow]);
      node.style.maxHeight = 'none';
      node.style.height = 'auto';
      node.style.overflow = 'visible';
    };
    unlock(root);
    for (const node of root.querySelectorAll('*')) {
      if (!(node instanceof HTMLElement)) continue;
      const style = getComputedStyle(node);
      const clipped = node.scrollHeight > node.clientHeight + 20 && /(auto|scroll|hidden)/.test(style.overflowY);
      const capped = style.maxHeight !== 'none';
      if (clipped || capped) unlock(node);
    }
    window.__etloProofScrollRestore = restore;
    return Math.ceil(root.getBoundingClientRect().height);
  })()`)
  let resizedViewport: { width: number; height: number } | undefined
  if (originalViewport && neededHeight + 64 > originalViewport.height) {
    resizedViewport = originalViewport
    await page.setViewportSize({
      width: originalViewport.width,
      height: Math.min(neededHeight + 64, 6_000),
    })
  }
  await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  return resizedViewport
}

async function restoreScrollContainers(
  page: Page,
  originalViewport: { width: number; height: number } | undefined,
) {
  await page.evaluate(`(() => {
    for (const [node, maxHeight, height, overflow] of window.__etloProofScrollRestore ?? []) {
      node.style.maxHeight = maxHeight;
      node.style.height = height;
      node.style.overflow = overflow;
    }
    delete window.__etloProofScrollRestore;
  })()`)
  if (originalViewport) await page.setViewportSize(originalViewport)
}

interface BrowserSettledGlobals {
  document: {
    getElementById: (id: string) => { classList: { contains: (name: string) => boolean } } | null
    body: { innerText: string } | null
  }
  getComputedStyle: (element: unknown) => { opacity: string }
  requestAnimationFrame: (cb: () => void) => number
  __etlo?: { settled?: (ms: number) => Promise<unknown> }
}

async function waitForPageSettled(page: Page, timeoutMs: number) {
  await page.waitForFunction(
    () => {
      const globals = globalThis as typeof globalThis & BrowserSettledGlobals
      const boot = globals.document.getElementById('boot')
      const bootDone =
        !boot || boot.classList.contains('done') || globals.getComputedStyle(boot).opacity === '0'
      const bodyText = globals.document.body ? globals.document.body.innerText.trim() : ''
      return bootDone && bodyText.length > 0
    },
    undefined,
    { timeout: timeoutMs },
  )
  await page.evaluate(async (limitMs: number) => {
    const globals = globalThis as typeof globalThis & BrowserSettledGlobals
    if (globals.__etlo?.settled) await globals.__etlo.settled(limitMs)
    await new Promise<void>((resolve) => {
      globals.requestAnimationFrame(() => {
        globals.requestAnimationFrame(() => resolve())
      })
    })
  }, timeoutMs)
}

function isExpectedAuthProbe(url: string, status: number, authMode: boolean): boolean {
  if (!authMode || status !== 401) return false
  try {
    return new URL(url).pathname === '/api/me'
  } catch {
    return false
  }
}

function attachErrorListeners(page: Page, errors: ProofErrors, apiRequests: string[], authMode: boolean) {
  page.on('pageerror', (error) => errors.page.push(String(error)))
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const sourceUrl = message.location().url
    if (sourceUrl.endsWith('/favicon.ico')) return
    if (authMode && isExpectedAuthProbe(sourceUrl, 401, authMode) && message.text().includes('401')) return
    errors.console.push(message.text())
  })
  page.on('response', (response) => {
    const status = response.status()
    const url = response.url()
    if (url.includes('/api/')) {
      try {
        const parsed = new URL(url)
        if (!parsed.pathname.endsWith('/events')) {
          apiRequests.push(`${response.request().method()} ${parsed.pathname}`)
        }
      } catch {
        void 0
      }
    }
    if (status < 400) return
    if (status === 404 && url.endsWith('/favicon.ico')) return
    if (isExpectedAuthProbe(url, status, authMode)) return
    errors.http.push({ status, url: sanitizeProofUrl(url) })
  })
}

function assertNavigated(page: Page, action: string) {
  if (page.url() === 'about:blank') {
    throw new Error(
      `Cannot call ${action}() on about:blank; call await goto('/?view=data') or await goto('/') first.`,
    )
  }
}

function createSnapper(page: Page, outDir: string, captures: ProofCapture[], nextSnapIndex?: () => number) {
  let localIndex = 0
  const allocate = nextSnapIndex ?? (() => ++localIndex)
  return async (label: string, options: SnapOptions = {}): Promise<ProofCapture> => {
    assertNavigated(page, 'snap')
    await mkdir(outDir, { recursive: true })
    const audit = await runLayoutAudit(page, options.selector)
    const expanded = options.selector !== undefined && Boolean(options.expandScroll)
    let restoredViewport: { width: number; height: number } | undefined
    if (expanded && options.selector) {
      restoredViewport = await expandScrollContainers(page, options.selector)
    }
    try {
      const index = String(allocate()).padStart(2, '0')
      const path = join(outDir, options.filename ?? `${index}-${slugify(label)}.png`)
      if (options.selector !== undefined) {
        await page.locator(options.selector).first().screenshot({ path })
      } else {
        await page.screenshot({ path, fullPage: options.fullPage })
      }
      const capture: ProofCapture = { label, path, bytes: Bun.file(path).size, audit }
      captures.push(capture)
      return capture
    } finally {
      if (expanded) await restoreScrollContainers(page, restoredViewport)
    }
  }
}

export async function openProofSessionPage(
  browser: Browser,
  options: SessionPageOptions,
): Promise<ProofSessionPage> {
  const context = await browser.newContext({
    viewport: { width: options.width ?? DEFAULT_WIDTH, height: options.height ?? DEFAULT_HEIGHT },
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
    colorScheme: options.colorScheme ?? 'dark',
    baseURL: options.baseUrl,
  })
  const errors: ProofErrors = { console: [], page: [], http: [], csp: [] }
  const captures: ProofCapture[] = []
  const apiRequests: string[] = []
  let cdpSession: CDPSession | undefined
  await context.exposeFunction('__etloProofRecordCsp', (violation: ProofCspViolation) => {
    errors.csp.push(violation)
  })
  await context.addInitScript(INSTANT_CSS_SCRIPT)
  await context.addInitScript(INSTALL_ORACLES_INIT_SCRIPT)
  const page = await context.newPage()
  page.setDefaultTimeout(DEFAULT_ACTION_TIMEOUT_MS)
  page.setDefaultNavigationTimeout(DEFAULT_NAV_TIMEOUT_MS)
  attachErrorListeners(page, errors, apiRequests, Boolean(options.authMode))

  const settled = (timeoutMs = 8_000) => waitForPageSettled(page, timeoutMs)
  const inspect = async (scope?: string): Promise<ProofInspection> => {
    const raw = await page.evaluate<ProofInspection>(`(() => {
      const targetScope = ${JSON.stringify(scope ?? null)};
      if (window.__etlo?.inspect) return window.__etlo.inspect(targetScope ?? undefined);
      const root = targetScope ? document.querySelector(targetScope) : document.body;
      return {
        url: window.location.href,
        heading: (root?.querySelector('h1, h2, [role="heading"]')?.textContent ?? '').trim(),
        inDialog: Boolean(document.querySelector('[role="dialog"]')),
        controls: [],
      };
    })()`)
    return { ...raw, url: sanitizeProofUrl(raw.url) }
  }

  const snapshot = async (): Promise<unknown[]> => {
    assertNavigated(page, 'snapshot')
    return page.evaluate<unknown[]>(`(async () => {
      if (!window.__etlo?.snapshot) throw new Error('window.__etlo.snapshot is unavailable; ensure the page is loaded in dev mode.');
      return window.__etlo.snapshot();
    })()`)
  }

  const act = async (steps: ProofAgentStep[]): Promise<Record<string, unknown>> => {
    assertNavigated(page, 'act')
    const result = await page.evaluate<Record<string, unknown>>(`(async () => {
      if (!window.__etlo?.act) throw new Error('window.__etlo.act is unavailable; ensure the page is loaded in dev mode.');
      return window.__etlo.act(${JSON.stringify(steps)});
    })()`)
    if (result.ok === false) {
      const err = result.error as { step?: number; message?: string } | undefined
      throw new Error(
        `UI SDK agent.act failed at step ${err?.step ?? '?'}: ${err?.message ?? JSON.stringify(result)}`,
      )
    }
    await settled()
    return result
  }

  const query = async (options: ProofAgentQuery): Promise<unknown> => {
    assertNavigated(page, 'query')
    return page.evaluate<unknown>(`(async () => {
      if (!window.__etlo?.query) throw new Error('window.__etlo.query is unavailable; ensure the page is loaded in dev mode.');
      return window.__etlo.query(${JSON.stringify(options)});
    })()`)
  }

  const checkPattern = async (selector: string, pattern: string): Promise<ProofPatternCheck> => {
    assertNavigated(page, 'checkPattern')
    return page.evaluate<ProofPatternCheck>(`(async () => {
      if (!window.__etlo?.checkPattern) throw new Error('window.__etlo.checkPattern is unavailable; ensure the page is loaded in dev mode.');
      return window.__etlo.checkPattern(${JSON.stringify(selector)}, ${JSON.stringify(pattern)});
    })()`)
  }

  const audit = async (scope?: string): Promise<LayoutAuditResult> => {
    assertNavigated(page, 'audit')
    return runLayoutAudit(page, scope)
  }

  const auditPatterns = async (scope?: string): Promise<ProofPatternAuditResult> => {
    assertNavigated(page, 'auditPatterns')
    return runAutoPatternAudit(page, checkPattern, scope)
  }

  const uiSdkReport = async (): Promise<ProofUiSdkReport> => {
    assertNavigated(page, 'uiSdkReport')
    return readUiSdkReport(page)
  }

  const telemetry = async (): Promise<ProofTelemetrySnapshot> => {
    assertNavigated(page, 'telemetry')
    if (!cdpSession) {
      cdpSession = await context.newCDPSession(page)
      await cdpSession.send('Performance.enable')
    }
    return readPageTelemetry(page, cdpSession, apiRequests)
  }

  const resetTelemetry = async (): Promise<void> => {
    apiRequests.length = 0
    if (page.url() !== 'about:blank') await clearUiSdkOracles(page)
  }

  const freezeClock = async (isoTimestamp = '2026-12-09T12:00:00.000Z'): Promise<void> => {
    await page.clock.setFixedTime(new Date(isoTimestamp))
  }

  const snap = createSnapper(page, options.outDir, captures, options.nextSnapIndex)
  const gridlines = async (label: string, snapOptions: SnapOptions = {}): Promise<ProofGridlinesCapture> => {
    assertNavigated(page, 'gridlines')
    const report = await runGridlinesAudit(page, { scope: snapOptions.selector, draw: true })
    try {
      const capture = await snap(label, snapOptions)
      return { capture, report }
    } finally {
      await clearGridlinesOverlay(page)
    }
  }

  return {
    page,
    context,
    errors,
    captures,
    goto: async (pathOrUrl = '/', timeoutMs = DEFAULT_NAV_TIMEOUT_MS) => {
      await page.goto(pathOrUrl, { waitUntil: 'load', timeout: timeoutMs })
      await settled(timeoutMs)
    },
    settled,
    go: async (view) => {
      assertNavigated(page, 'go')
      const ok = await page.evaluate<boolean>(`(() => {
        if (!window.__etlo?.go) return false;
        window.__etlo.go(${JSON.stringify(view)});
        return true;
      })()`)
      if (!ok) throw new Error('window.__etlo.go is unavailable; ensure the page is loaded in dev mode.')
      await settled()
    },
    openSettings: async (section = 'general') => {
      assertNavigated(page, 'openSettings')
      const ok = await page.evaluate<boolean>(`(() => {
        if (!window.__etlo?.openSettings) return false;
        window.__etlo.openSettings(${JSON.stringify(section)});
        return true;
      })()`)
      if (!ok) {
        throw new Error('window.__etlo.openSettings is unavailable; ensure the page is loaded in dev mode.')
      }
      await page.getByRole('dialog').waitFor({ state: 'visible' })
    },
    inspect,
    snapshot,
    act,
    query,
    checkPattern,
    auditPatterns,
    uiSdkReport,
    telemetry,
    resetTelemetry,
    freezeClock,
    audit,
    snap,
    gridlines,
    clearErrors: () => {
      errors.console.length = 0
      errors.page.length = 0
      errors.http.length = 0
      errors.csp.length = 0
    },
    assertNoErrors: () => {
      if (
        errors.console.length === 0 &&
        errors.page.length === 0 &&
        errors.http.length === 0 &&
        errors.csp.length === 0
      ) {
        return
      }
      throw new Error(
        `Page recorded runtime/network/CSP errors: console=${JSON.stringify(errors.console)} page=${JSON.stringify(errors.page)} http=${JSON.stringify(errors.http)} csp=${JSON.stringify(errors.csp)}`,
      )
    },
    diagnostics: async () => {
      const snapshot = await Promise.race([
        inspect().catch(() => undefined),
        new Promise<undefined>((resolve) => {
          const timer = setTimeout(() => resolve(undefined), 500)
          timer.unref()
        }),
      ])
      return (
        `URL: ${sanitizeProofUrl(page.url())}\n` +
        `Inspection: ${JSON.stringify(snapshot ?? null)}\n` +
        `Errors: console=${JSON.stringify(errors.console)} page=${JSON.stringify(errors.page)} http=${JSON.stringify(errors.http)} csp=${JSON.stringify(errors.csp)}`
      )
    },
    close: async () => {
      await context.close()
    },
  }
}
