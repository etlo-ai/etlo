import {
  SignInNeeded,
  waitFor,
  type BrowserPage,
  type ConnectorContext,
  type PageVisit,
} from '../connector.ts'
import { TemplateRenderer, type TemplateValues } from './request-builder.ts'
import type { BrowserConnectorSpec, SignedInCheck } from './spec.ts'

export const REFUSED_STATUSES = new Set([401, 403])

export function startPageOf(spec: BrowserConnectorSpec, values: TemplateValues) {
  return new TemplateRenderer(spec.config, 'withheld').text(
    spec.browser.startPage,
    'browser.startPage',
    values,
  )
}

export async function openStartPage(
  spec: BrowserConnectorSpec,
  templates: TemplateRenderer,
  ctx: ConnectorContext,
) {
  const page = ctx.page
  if (!page) {
    throw new Error(
      `${spec.name} reads a website, so it runs only where the engine has a browser: open the desktop app`,
    )
  }
  const pace = () => waitFor(ctx, spec.browser.delayMs, 'pace')
  const startPage = await templates.text(spec.browser.startPage, 'browser.startPage', ctx)
  const check = spec.browser.signedIn
  if (check && 'page' in check) {
    const checkPage = await templates.text(check.page, 'browser.signedIn.page', ctx)
    const visit = await page.navigate(checkPage)
    const signedOut =
      'loginPath' in check
        ? signedOutAt(visit, check.loginPath)
        : await elementMissing(page, visit, check.selector)
    if (signedOut) throw new SignInNeeded(spec.name, signedOut)
    if (sameAddress(visit.url, startPage)) return visit
    await pace()
  }
  const visit = await navigateSignedIn(spec.name, page, startPage)
  if (check && 'request' in check) {
    await pace()
    await checkRequest(spec, check, templates, ctx)
  }
  return visit
}

async function navigateSignedIn(connector: string, page: BrowserPage, url: string) {
  const visit = await page.navigate(url)
  if (REFUSED_STATUSES.has(visit.status)) {
    throw new SignInNeeded(connector, `${url} answered ${visit.status}`)
  }
  return visit
}

function signedOutAt(visit: PageVisit, loginPath: string) {
  if (REFUSED_STATUSES.has(visit.status)) return `the check page answered ${visit.status}`
  const path = new URL(visit.url).pathname
  if (path.startsWith(loginPath)) return `the check page led to the sign-in page (${loginPath})`
  return null
}

const ELEMENT_WAIT_MS = 5_000

async function elementMissing(page: BrowserPage, visit: PageVisit, selector: string) {
  if (REFUSED_STATUSES.has(visit.status)) return `the check page answered ${visit.status}`
  try {
    await page.extract({ waitFor: selector, waitMs: ELEMENT_WAIT_MS, items: selector, fields: {} })
    return null
  } catch {
    return `the check page never showed ${selector}`
  }
}

async function checkRequest(
  spec: BrowserConnectorSpec,
  check: Extract<SignedInCheck, { request: string }>,
  templates: TemplateRenderer,
  ctx: ConnectorContext,
) {
  const base = await templates.text(spec.baseUrl, 'baseUrl', ctx)
  const path = await templates.text(check.request, 'browser.signedIn.request', ctx)
  const url = new URL(`${base.replace(/\/+$/, '')}${path}`)
  const response = await ctx.fetch(url.toString(), {
    headers: { accept: 'application/json' },
    signal: ctx.signal,
  })
  await response.body?.cancel()
  if (!check.status.includes(response.status)) {
    throw new SignInNeeded(spec.name, `the check request ${path} answered ${response.status}`)
  }
}

export function sameAddress(a: string, b: string) {
  return URL.canParse(a) && URL.canParse(b) && new URL(a).href === new URL(b).href
}

export function signedInFetch(connector: string, fetch: typeof globalThis.fetch) {
  return (async (input, init) => {
    const response = await fetch(input, init)
    const url = input instanceof Request ? input.url : String(input)
    const shown = new URL(url).pathname
    if (REFUSED_STATUSES.has(response.status)) {
      await response.body?.cancel()
      throw new SignInNeeded(connector, `the site answered ${shown} with ${response.status}`)
    }
    const type = response.headers.get('content-type') ?? ''
    if (response.ok && type.includes('text/html')) {
      await response.body?.cancel()
      throw new SignInNeeded(
        connector,
        `the site answered ${shown} with a page (a sign-in, CAPTCHA or block page) where data was expected`,
      )
    }
    return response
  }) as typeof globalThis.fetch
}
