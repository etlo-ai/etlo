import type { PageVisit } from '@etlo/connector-sdk'
import { onCleanup } from './harness.ts'

export interface SignInPage {
  submit(path: string, fields: Record<string, string>): Promise<PageVisit>
}

interface Invoice {
  id: number
  number: string
  total: number
  updated_at: string
  customer: string
}

interface SiteHit {
  method: string
  host: string
  path: string
  visitor: boolean
  atMs: number
}

export type SiteRedesign = 'emptied' | 'renamed' | 'retyped' | 'unkeyed' | 'wrapped'

const PAGE_SIZE = 2

function listed(invoice: Invoice, redesign: SiteRedesign | null): Record<string, unknown> {
  if (redesign === 'renamed') {
    const { total, ...rest } = invoice
    return { ...rest, amount: total }
  }
  if (redesign === 'retyped') return { ...invoice, total: invoice.total.toFixed(2) }
  if (redesign === 'unkeyed') {
    const { id: _, ...rest } = invoice
    return rest
  }
  return { ...invoice }
}

const ACCOUNT = { user: 'ada', password: 'correct horse battery staple' }

export async function fixtureUser(page: SignInPage) {
  await page.submit('/login', ACCOUNT)
}

const LOOPBACK_BIND_ATTEMPTS = 20

interface SiteHandler {
  fetch(request: Request): Response | Promise<Response>
}

// macOS: a server on `::` may take a port another process holds on 127.0.0.1, whose listener then answers 127.0.0.1.
function serveOnBothLoopbacks(site: SiteHandler) {
  const fetch = (request: Request) => site.fetch(request)
  for (let attempt = 0; attempt < LOOPBACK_BIND_ATTEMPTS; attempt++) {
    const ipv4 = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch })
    try {
      const ipv6 = Bun.serve({ hostname: '::1', port: ipv4.port, fetch })
      onCleanup(() => Promise.all([ipv4.stop(true), ipv6.stop(true)]))
      return { port: ipv4.port }
    } catch (error) {
      void ipv4.stop(true)
      if (!(error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')) throw error
    }
  }
  throw new Error(
    `No port was free on both 127.0.0.1 and ::1 in ${LOOPBACK_BIND_ATTEMPTS} tries: stop the servers ` +
      'holding loopback ports and run the test again',
  )
}

export function fixtureSite() {
  const invoices: Invoice[] = [
    { id: 1, number: 'INV-1', total: 120.5, updated_at: '2026-10-01T09:00:00Z', customer: 'Acme' },
    { id: 2, number: 'INV-2', total: 80, updated_at: '2026-10-02T09:00:00Z', customer: 'Globex' },
    { id: 3, number: 'INV-3', total: 42.25, updated_at: '2026-10-03T09:00:00Z', customer: 'Initech' },
  ]
  const invoiceAt = (path: string, prefix: string) =>
    invoices.find((invoice) => `${prefix}${invoice.id}` === path)
  const hits: SiteHit[] = []
  let robots: string | null = null
  const sessions = new Set<string>()
  let challenge = false
  let redesign: SiteRedesign | null = null
  const inLists = () => (redesign === 'emptied' ? [] : invoices)
  const memberRoute = (url: URL, session: string | undefined, signedIn: boolean): Response | null => {
    const p = url.pathname
    if (p.startsWith('/members') && !signedIn) {
      return new Response(null, { status: 302, headers: { location: '/login' } })
    }
    if (p === '/members/leak') {
      return new Response(null, { status: 302, headers: { location: `/members?sid=${session}` } })
    }
    if (p === '/members/away') {
      return new Response(null, {
        status: 302,
        headers: { location: `http://localhost:${url.port}/?sid=${session}` },
      })
    }
    if (!p.startsWith('/api/members/')) return null
    if (!signedIn) return Response.json({ error: 'sign in first' }, { status: 401 })
    if (challenge) return html(CAPTCHA_PAGE)
    return p === '/api/members/echo'
      ? Response.json({ error: `unknown session ${session}` }, { status: 400 })
      : null
  }
  const invoiceApiList = (url: URL, authorized: boolean) => {
    if (!authorized) return Response.json({ error: 'no session' }, { status: 401 })
    const since = url.searchParams.get('since')
    const changed = inLists().filter((inv) => !since || Date.parse(inv.updated_at) > Date.parse(since))
    const page = Number(url.searchParams.get('page') ?? 1)
    const slice = changed.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((inv) => listed(inv, redesign))
    return Response.json(redesign === 'wrapped' ? { data: { items: slice } } : { invoices: slice })
  }
  const invoiceHtmlList = (url: URL) => {
    const page = Number(url.searchParams.get('page') ?? 1)
    const sorted = inLists().toSorted((a, b) => a.id - b.id)
    const more = page * PAGE_SIZE < sorted.length
    const slice = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
    return html(listPageWithoutCustomers(slice, more ? `/invoices?page=${page + 1}` : null, redesign))
  }
  const routePath = (url: URL, authorized: boolean, visitor: boolean): Response => {
    switch (url.pathname) {
      case '/members':
        return html(MEMBERS_PAGE)
      case '/controls':
        return html(controlsPage(url.port))
      case '/':
        return new Response(HOME_PAGE, {
          headers: { 'content-type': 'text/html', 'set-cookie': 'visitor=v1; Path=/; HttpOnly' },
        })
      case '/media':
        return new Response(mediaPage(url.port), { headers: { 'content-type': 'text/html' } })
      case '/writes':
        return html(WRITES_PAGE)
      case '/big':
        return html(BIG_PAGE)
      case '/api/big':
        return Response.json(ESCAPE_HEAVY_RESPONSE)
      case '/api/profile':
        return Response.json(PROFILE)
      case '/pixel.png':
        return new Response(PIXEL, { headers: { 'content-type': 'image/png' } })
      case '/style.css':
        return new Response('body { color: black }', { headers: { 'content-type': 'text/css' } })
      case '/lib.js':
        return new Response('window.libLoaded = true', { headers: { 'content-type': 'text/javascript' } })
      case '/api/search':
        return Response.json({ found: invoices })
      case '/api/moved':
        return new Response(null, { status: 307, headers: { location: '/api/invoices' } })
      case '/robots.txt':
        return robots === null
          ? new Response('not found', { status: 404 })
          : new Response(robots, { headers: { 'content-type': 'text/plain' } })
      case '/old':
        return new Response(null, { status: 302, headers: { location: '/' } })
      case '/away':
        return new Response(null, { status: 302, headers: { location: `http://localhost:${url.port}/` } })
      case '/api/members/invoices':
      case '/api/invoices':
        return invoiceApiList(url, authorized)
      case '/invoices':
        return invoiceHtmlList(url)
      default: {
        const shown = invoiceAt(url.pathname, '/invoices/')
        if (shown) return html(invoicePage(shown))
        const detail = invoiceAt(url.pathname, '/api/invoices/')
        if (detail && visitor) return Response.json({ invoice: detail })
        return new Response('not found', { status: 404 })
      }
    }
  }
  const server = serveOnBothLoopbacks({
    fetch(request) {
      const url = new URL(request.url)
      const cookie = request.headers.get('cookie') ?? ''
      const visitor = /(?:^|;\s*)visitor=/.test(cookie)
      hits.push({
        method: request.method,
        host: url.hostname,
        path: url.pathname,
        visitor,
        atMs: performance.now(),
      })
      const session = /(?:^|;\s*)session=([^;]+)/.exec(cookie)?.[1]
      const signedIn = session !== undefined && sessions.has(session)
      if (url.pathname === '/login') return signInPage(request, sessions)
      if (url.pathname === '/guest') return startSession(sessions, '/members')
      return memberRoute(url, session, signedIn) ?? routePath(url, visitor || signedIn, visitor)
    },
  })
  const origin = `http://127.0.0.1:${server.port}`
  return {
    origin,
    hits,
    get robots() {
      return robots
    },
    set robots(text: string | null) {
      robots = text
    },
    sessions,
    expire() {
      sessions.clear()
    },
    challenge(on = true) {
      challenge = on
    },
    user: fixtureUser,
    redesign(change: SiteRedesign) {
      redesign = change
    },
    put(invoice: Invoice) {
      const at = invoices.findIndex((known) => known.id === invoice.id)
      if (at >= 0) invoices.splice(at, 1)
      invoices.push(invoice)
    },
  }
}

async function signInPage(request: Request, sessions: Set<string>) {
  if (request.method !== 'POST') return html(SIGN_IN_PAGE)
  const form = new URLSearchParams(await request.text())
  if (form.get('user') !== ACCOUNT.user || form.get('password') !== ACCOUNT.password) {
    return new Response(SIGN_IN_PAGE, { status: 401, headers: { 'content-type': 'text/html' } })
  }
  return startSession(sessions, '/members')
}

function startSession(sessions: Set<string>, next: string) {
  const session = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '')
  sessions.add(session)
  const cookie = `session=${session}; Path=/; HttpOnly`
  return new Response(null, { status: 303, headers: { location: next, 'set-cookie': cookie } })
}

const SIGN_IN_PAGE = `<!doctype html>
<title>Sign in</title>
<form method="post" action="/login">
  <input name="user"><input name="password" type="password"><button>Sign in</button>
</form>`

const MEMBERS_PAGE = `<!doctype html>
<title>Your invoices</title>
<ul id="invoices"></ul>
<script>
  fetch('/api/members/invoices').then((r) => r.json()).then(({ invoices }) => {
    for (const invoice of invoices) document.getElementById('invoices').append(invoice.number)
  })
</script>`

function controlsPage(port: string) {
  return `<!doctype html>
<title>Controls</title>
<style>nav { display: flex }</style>
<nav class="pagination"><button>2</button></nav>
<button id="delete" onclick="remove()">Delete invoice</button>
<form action="/api/search" method="post">
  <input type="hidden" name="csrf" value="csrf-value"><input name="q"><button>Search</button>
</form>
<a id="script-link" href="javascript:void 0">Refresh</a>
<a id="away" href="http://localhost:${port}/">Elsewhere</a>
<script>window.ready = true</script>`
}

const CAPTCHA_PAGE = `<!doctype html>
<title>Are you a robot?</title>
<p>Tick the box to go on.</p>`

const HOME_PAGE = `<!doctype html>
<title>Invoices</title>
<ul id="invoices"></ul>
<script>
  fetch('/api/invoices').then((r) => r.json()).then(({ invoices }) => {
    for (const invoice of invoices) document.getElementById('invoices').append(invoice.number)
  })
</script>`

const WRITES_PAGE = `<!doctype html>
<title>Writes</title>
<script>
  fetch('/api/search', { method: 'POST' })
  fetch('/api/search', { method: 'PUT' })
  fetch('/api/search', { method: 'DELETE' })
  fetch('/api/search', { method: 'HEAD' })
</script>`

const BIG_PAGE = `<!doctype html>
<title>Big</title>
<main>${'<p class="row">A row of the list, <a href="/invoices">with a link</a></p>'.repeat(800)}</main>
<a id="more" href="/invoices">More</a>
<script>
${Array.from({ length: 300 }, (_, i) => `  fetch('/api/big?page=${i}&since=2026-10-01')`).join('\n')}
</script>`

const ESCAPE_HEAVY_RESPONSE = { rows: Array.from({ length: 2_000 }, (_, i) => `"quoted"\n${i}`) }

export const PROFILE = {
  name: 'Ada',
  access_token: 'tok-1234567890',
  settings: { apiKey: 'key-1234567890', theme: 'dark' },
  debug: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZGEifQ.c2lnbmF0dXJlLXZhbHVl',
}

const PIXEL = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='),
  (char) => char.charCodeAt(0),
)

function mediaPage(port: string) {
  const elsewhere = `http://localhost:${port}`
  return `<!doctype html>
<title>Media</title>
<link rel="stylesheet" href="${elsewhere}/style.css">
<img src="/pixel.png">
<img src="${elsewhere}/pixel.png">
<video src="${elsewhere}/clip.mp4" preload="auto"></video>
<script src="${elsewhere}/lib.js"></script>
<script>fetch('${elsewhere}/api/invoices')</script>`
}

const html = (body: string) => new Response(body, { headers: { 'content-type': 'text/html' } })

function listPageWithoutCustomers(shown: Invoice[], next: string | null, redesign: SiteRedesign | null) {
  const rows = shown.map(
    (invoice) =>
      `<tr${redesign === 'unkeyed' ? '' : ` data-id="${invoice.id}"`}>
        <td class="number"><a href="/invoices/${invoice.id}">${invoice.number}</a></td>
        <td class="${redesign === 'renamed' ? 'amount' : 'total'}">
          ${invoice.total.toFixed(2)}
        </td>
      </tr>`,
  )
  return `<!doctype html>
<title>Invoices</title>
<table class="invoices"><tbody>${rows.join('')}</tbody></table>
${next ? `<a rel="next" href="${next}">Next</a>` : ''}`
}

function invoicePage(invoice: Invoice) {
  return `<!doctype html>
<title>${invoice.number}</title>
<main class="invoice" data-id="${invoice.id}"><h1>${invoice.number}</h1><p class="customer">${invoice.customer}</p></main>`
}
