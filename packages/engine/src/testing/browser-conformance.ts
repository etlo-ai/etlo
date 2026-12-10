import { afterEach, describe, expect, test } from 'bun:test'
import type { SelectorExtraction } from '@etlo/connector-sdk'
import type { BrowserHost, HostSessionOptions, NetworkRules } from '../browser/protocol.ts'
import { failureOf, fixtureSite } from './browser-host.ts'
import { cleanup, until } from './harness.ts'

const FIXTURE_RULES: NetworkRules = {
  hosts: [{ kind: 'fixed', host: '127.0.0.1' }],
  allowPrivateNetwork: true,
  networkAccess: 'private',
  scriptHosts: [],
  posts: {},
}

const servedOn = (hits: { host: string; path: string }[], host: string) =>
  hits.filter((hit) => hit.host === host).map((hit) => hit.path)

function sessionFor(partition: string, rules: NetworkRules = FIXTURE_RULES): HostSessionOptions {
  return { partition, rules }
}

const GET = { method: 'GET', headers: { accept: 'application/json' } }

const LIST_EXTRACTION: SelectorExtraction = {
  waitMs: 0,
  items: 'table.invoices tbody tr',
  fields: {
    id: { selector: '', attribute: 'data-id' },
    number: { selector: 'td.number' },
    link: { selector: 'td.number a', attribute: 'href' },
    total: { selector: 'td.total' },
    missing: { selector: 'td.due' },
  },
  next: 'a[rel=next]',
}

export interface ConformanceOptions {
  signsIn?: boolean
}

const portOf = (origin: string) => new URL(origin).port

export function browserHostConformance(
  name: string,
  makeHost: () => BrowserHost | Promise<BrowserHost>,
  { signsIn = true }: ConformanceOptions = {},
) {
  describe(`browser host conformance: ${name}`, () => {
    afterEach(cleanup)

    test.if(signsIn)(
      'a page shown for sign-in comes back once the user is done, where it ended, and its session is signed in',
      async () => {
        const site = fixtureSite()
        const host = await makeHost()
        const members = { url: `${site.origin}/api/members/invoices`, ...GET }
        await host.open('s1', sessionFor('sign-in'))
        expect(await host.signIn('s1', `${site.origin}/members`)).toEqual({
          url: `${site.origin}/members`,
          status: 200,
        })
        expect(await host.navigate('s1', `${site.origin}/members`)).toEqual({
          url: `${site.origin}/members`,
          status: 200,
        })
        expect((await host.fetch('s1', members)).status).toBe(200)
        expect(site.hits.filter((hit) => hit.method === 'POST').map((hit) => hit.path)).toEqual(['/login'])
        await host.close('s1')
      },
    )

    test('a navigation loads the page, following redirects, and says where it ended and how', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('navigation'))
      expect(await host.navigate('s1', `${site.origin}/`)).toEqual({ url: `${site.origin}/`, status: 200 })
      expect(await host.navigate('s1', `${site.origin}/old`)).toEqual({ url: `${site.origin}/`, status: 200 })
      expect(await host.navigate('s1', `${site.origin}/gone`)).toEqual({
        url: `${site.origin}/gone`,
        status: 404,
      })
      await host.close('s1')
    })

    test("a request from inside the page carries the page's cookies, and only its partition's", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('cookies-a'))
      await host.navigate('s1', `${site.origin}/`)
      const answer = await host.fetch('s1', { url: `${site.origin}/api/invoices`, ...GET })
      expect(answer.status).toBe(200)
      expect(JSON.parse(answer.body)).toEqual({
        invoices: [expect.objectContaining({ id: 1 }), expect.objectContaining({ id: 2 })],
      })

      await host.open('s2', sessionFor('cookies-b'))
      await host.navigate('s2', `${site.origin}/gone`)
      const stranger = await host.fetch('s2', { url: `${site.origin}/api/invoices`, ...GET })
      expect(stranger.status).toBe(401)
      await host.close('s1')
      await host.close('s2')
    })

    test("two sources on the same site never share a session, and a forgotten partition's session is gone", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      const members = { url: `${site.origin}/api/members/invoices`, ...GET }
      await host.open('a', sessionFor('session-a'))
      await host.navigate('a', `${site.origin}/guest`)
      expect((await host.fetch('a', members)).status).toBe(200)

      await host.open('b', sessionFor('session-b'))
      expect(await host.navigate('b', `${site.origin}/members`)).toEqual({
        url: `${site.origin}/login`,
        status: 200,
      })
      expect((await host.fetch('b', members)).status).toBe(401)
      await host.close('a')
      await host.close('b')

      await host.forget('session-a')
      await host.open('again', sessionFor('session-a'))
      await host.navigate('again', `${site.origin}/gone`)
      expect((await host.fetch('again', members)).status).toBe(401)
      await host.close('again')
    })

    test("nothing a host returns shows the session's cookie: bodies, headers, addresses, errors", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('masking'))
      await host.navigate('s1', `${site.origin}/gone`)
      const signedIn = await host.fetch('s1', { url: `${site.origin}/guest`, ...GET })
      expect(signedIn.headers['set-cookie']).toBeUndefined()
      const [cookie] = site.sessions
      expect(cookie).toBeDefined()

      const echoed = await host.fetch('s1', { url: `${site.origin}/api/members/echo`, ...GET })
      const leaked = await host.navigate('s1', `${site.origin}/members/leak`)
      const refused = await failureOf(host.navigate('s1', `${site.origin}/members/away`))
      const seen = JSON.stringify([echoed, leaked, refused])
      expect(echoed.status).toBe(400)
      expect(refused).toContain('localhost')
      expect(seen).toContain('***')
      expect(seen).not.toContain(cookie!)
      await host.close('s1')
    })

    test('a request from inside a page is refused before any page has loaded', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('unloaded'))
      expect(await failureOf(host.fetch('s1', { url: `${site.origin}/api/invoices`, ...GET }))).not.toBe(
        'it succeeded',
      )
      expect(site.hits).toEqual([])
      await host.close('s1')
    })

    test("an extraction reads each item's fields by selector, as text or an attribute, and the next link", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('extraction'))
      await host.navigate('s1', `${site.origin}/invoices`)

      const extracted = await host.extract('s1', LIST_EXTRACTION)
      expect(extracted).toEqual({
        items: [
          { id: '1', number: 'INV-1', link: '/invoices/1', total: '120.50', missing: null },
          { id: '2', number: 'INV-2', link: '/invoices/2', total: '80.00', missing: null },
        ],
        next: `${site.origin}/invoices?page=2`,
      })
      await host.navigate('s1', extracted.next!)
      expect(await host.extract('s1', LIST_EXTRACTION)).toEqual({
        items: [{ id: '3', number: 'INV-3', link: '/invoices/3', total: '42.25', missing: null }],
        next: null,
      })
      await host.close('s1')
    })

    test('an extraction waits for its condition, and fails naming it when the page never shows it', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('waiting'))
      await host.navigate('s1', `${site.origin}/invoices`)

      const shown = await host.extract('s1', { ...LIST_EXTRACTION, waitFor: 'table.invoices', waitMs: 2000 })
      expect(shown.items).toHaveLength(2)
      const never = { ...LIST_EXTRACTION, waitFor: 'table.payments', waitMs: 300 }
      expect(await failureOf(host.extract('s1', never))).toContain('table.payments')
      await host.close('s1')
    })

    test('an extraction is refused before any page has loaded', async () => {
      const host = await makeHost()
      await host.open('s1', sessionFor('extraction-unloaded'))
      expect(await failureOf(host.extract('s1', LIST_EXTRACTION))).not.toBe('it succeeded')
      await host.close('s1')
    })

    test("a navigation goes only to the connector's hosts, checked on every redirect hop", async () => {
      const site = fixtureSite()
      const elsewhere = `http://localhost:${portOf(site.origin)}`
      const host = await makeHost()
      await host.open('s1', sessionFor('hosts-navigation'))

      expect(await failureOf(host.navigate('s1', `${elsewhere}/`))).toContain('localhost')
      expect(await failureOf(host.navigate('s1', `${site.origin}/away`))).toContain('localhost')
      expect(site.hits.map((hit) => `${hit.host}${hit.path}`)).toEqual(['127.0.0.1/away'])
      await host.close('s1')
    })

    test("a request from inside the page goes only to the connector's hosts", async () => {
      const site = fixtureSite()
      const elsewhere = `http://localhost:${portOf(site.origin)}`
      const host = await makeHost()
      await host.open('s1', sessionFor('hosts-fetch'))
      await host.navigate('s1', `${site.origin}/gone`)

      expect(await failureOf(host.fetch('s1', { url: `${elsewhere}/api/invoices`, ...GET }))).toContain(
        'localhost',
      )
      expect(site.hits.filter((hit) => hit.host === 'localhost')).toEqual([])
      await host.close('s1')
    })

    test('private, loopback, CGNAT, link-local and metadata addresses are refused, though declared', async () => {
      const site = fixtureSite()
      const addresses = ['127.0.0.1', '10.0.0.1', '192.168.1.1', '100.64.0.1', '169.254.169.254', '::1']
      const hosts = addresses.map((address) => ({ kind: 'fixed' as const, host: address }))
      const rules: NetworkRules = { ...FIXTURE_RULES, hosts, allowPrivateNetwork: false }
      const host = await makeHost()
      await host.open('s1', sessionFor('private', rules))

      for (const address of addresses) {
        const named = address.includes(':') ? `[${address}]` : address
        expect(await failureOf(host.navigate('s1', `http://${named}:${portOf(site.origin)}/`))).toContain(
          'private address',
        )
      }
      expect(site.hits).toEqual([])
      await host.close('s1')
    })

    test('a host the user typed may be private under private network access, never under public', async () => {
      const site = fixtureSite()
      const hosts = [{ kind: 'typed' as const, host: '127.0.0.1' }]
      const host = await makeHost()
      await host.open(
        'desktop',
        sessionFor('typed-private', { ...FIXTURE_RULES, hosts, allowPrivateNetwork: false }),
      )
      await host.open(
        'served',
        sessionFor('typed-public', {
          ...FIXTURE_RULES,
          hosts,
          allowPrivateNetwork: false,
          networkAccess: 'public',
        }),
      )

      expect(await host.navigate('desktop', `${site.origin}/`)).toEqual({
        url: `${site.origin}/`,
        status: 200,
      })
      expect(await failureOf(host.navigate('served', `${site.origin}/gone`))).toContain('private address')
      expect(site.hits.map((hit) => hit.path)).not.toContain('/gone')
      await host.close('desktop')
      await host.close('served')
    })

    test("images, styles, media and scripts from other hosts don't load; the site's own do", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('subresources'))
      expect(await host.navigate('s1', `${site.origin}/media`)).toEqual({
        url: `${site.origin}/media`,
        status: 200,
      })

      expect(servedOn(site.hits, '127.0.0.1')).toEqual(expect.arrayContaining(['/media', '/pixel.png']))
      expect(servedOn(site.hits, 'localhost')).toEqual([])
      await host.close('s1')
    })

    test('a confirmed script host loads scripts and nothing else', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('script-hosts', { ...FIXTURE_RULES, scriptHosts: ['localhost'] }))
      await host.navigate('s1', `${site.origin}/media`)
      expect(servedOn(site.hits, 'localhost')).toEqual(['/lib.js'])

      const elsewhere = `http://localhost:${portOf(site.origin)}`
      expect(await failureOf(host.navigate('s1', `${elsewhere}/lib.js`))).toContain('localhost')
      expect(await failureOf(host.fetch('s1', { url: `${elsewhere}/lib.js`, ...GET }))).toContain('localhost')
      expect(servedOn(site.hits, 'localhost')).toEqual(['/lib.js'])
      await host.close('s1')
    })

    test('a request from inside the page is a GET, or a POST the stream being read was approved for', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      const posts = { search: ['/api/search'], other: ['/api/other'] }
      await host.open('s1', sessionFor('methods', { ...FIXTURE_RULES, posts }))
      await host.navigate('s1', `${site.origin}/gone`)
      const json = { 'content-type': 'application/json' }
      const post = (path: string, method = 'POST') =>
        host.fetch('s1', { url: `${site.origin}${path}`, method, headers: json, body: '{}' })
      const bodiless = (method: string) =>
        host.fetch('s1', { url: `${site.origin}/api/search`, method, headers: {} })

      expect(await failureOf(post('/api/search'))).toContain('/api/search')
      await host.readStream('s1', 'other')
      expect(await failureOf(post('/api/search'))).toContain('/api/search')

      await host.readStream('s1', 'search')
      expect((await post('/api/search')).status).toBe(200)
      for (const method of ['PUT', 'PATCH', 'DELETE']) {
        expect(await failureOf(post('/api/search', method))).toContain(method)
      }
      for (const method of ['HEAD', 'OPTIONS']) expect(await failureOf(bodiless(method))).toContain(method)
      expect(await failureOf(post('/api/invoices'))).toContain('/api/invoices')
      await host.readStream('s1', null)
      expect(await failureOf(post('/api/search'))).toContain('/api/search')

      const sent = site.hits.filter((hit) => hit.method !== 'GET').map((hit) => `${hit.method} ${hit.path}`)
      expect(sent).toEqual(['POST /api/search'])
      await host.close('s1')
    })

    test("an approved POST redirected by a 307 keeps its method, and is refused on the hop to a path it wasn't approved for", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('moved-post', { ...FIXTURE_RULES, posts: { search: ['/api/moved'] } }))
      await host.navigate('s1', `${site.origin}/gone`)
      await host.readStream('s1', 'search')
      const moved = host.fetch('s1', {
        url: `${site.origin}/api/moved`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(await failureOf(moved)).toContain('/api/invoices')
      const sent = site.hits.filter((hit) => hit.method !== 'GET').map((hit) => `${hit.method} ${hit.path}`)
      expect(sent).toEqual(['POST /api/moved'])
      await host.close('s1')
    })

    test("a page's own scripts send no write while a stream reads, not even a POST approved for another stream", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open(
        's1',
        sessionFor('page-writes', { ...FIXTURE_RULES, posts: { search: ['/api/search'] } }),
      )
      await host.readStream('s1', 'invoice')
      await host.navigate('s1', `${site.origin}/writes`)
      const refused = await until(
        () => host.requests('s1'),
        (requests) => requests.filter((request) => request.refused).length >= 4,
      )
      const methods = refused.filter((request) => request.refused).map((request) => request.method)
      expect(methods.toSorted()).toEqual(['DELETE', 'HEAD', 'POST', 'PUT'])
      expect(site.hits.filter((hit) => hit.method !== 'GET')).toEqual([])
      await host.close('s1')
    })

    test("the requests a page made are listed, its scripts' own included, and a response's body reads as served", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('capture'))
      await host.navigate('s1', `${site.origin}/`)
      // Electron: `loadURL` resolves at `did-finish-load`, once `onload` fired; the page's own fetches may still be open.
      const isFetch = (request: { url: string; status: number | null }) =>
        request.url === `${site.origin}/api/invoices` && request.status !== null
      const listed = await until(
        () => host.requests('s1'),
        (requests) => requests.some(isFetch),
      )
      const fetched = listed.find(isFetch)!
      expect(listed[0]).toMatchObject({
        url: `${site.origin}/`,
        method: 'GET',
        kind: 'document',
        status: 200,
      })
      expect(fetched).toMatchObject({ method: 'GET', kind: 'fetch', status: 200 })
      expect(fetched.contentType).toContain('application/json')
      const body = JSON.parse(await host.responseBody('s1', fetched.id)) as { invoices: unknown[] }
      expect(body.invoices).toHaveLength(2)

      await host.navigate('s1', `${site.origin}/invoices`)
      expect((await host.requests('s1')).map((request) => request.url)).toEqual([`${site.origin}/invoices`])
      expect(await failureOf(host.responseBody('s1', 'no-such-request'))).not.toBe('it succeeded')
      await host.close('s1')
    })

    test('a request the rules refused is listed with why, and has no body to read', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('capture-refused'))
      await host.navigate('s1', `${site.origin}/media`)

      const elsewhere = `http://localhost:${portOf(site.origin)}/lib.js`
      const isRefused = (request: { url: string }) => request.url === elsewhere
      const listed = await until(
        () => host.requests('s1'),
        (requests) => requests.some(isRefused),
      )
      const refused = listed.find(isRefused)!
      expect(refused).toMatchObject({ kind: 'script', status: null })
      expect(refused.refused).toContain('localhost')
      expect(await failureOf(host.responseBody('s1', refused.id))).not.toBe('it succeeded')
      await host.close('s1')
    })

    test('a click follows a link and presses a pagination control, and is refused for fields, forms and other buttons', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('clicks'))
      await host.navigate('s1', `${site.origin}/invoices`)
      expect(await host.click('s1', 'a[rel=next]')).toEqual({
        url: `${site.origin}/invoices?page=2`,
        status: 200,
      })

      await host.navigate('s1', `${site.origin}/controls`)
      expect(await host.click('s1', 'nav.pagination button')).toEqual({
        url: `${site.origin}/controls`,
        status: 200,
      })
      expect(await failureOf(host.click('s1', '#delete'))).toContain("doesn't page through a list")
      expect(await failureOf(host.click('s1', 'input[name=q]'))).toContain('types nothing')
      expect(await failureOf(host.click('s1', 'form button'))).toContain('submits no form')
      expect(await failureOf(host.click('s1', '#script-link'))).toContain('runs a script')
      expect(await failureOf(host.click('s1', '#away'))).toContain('localhost')
      expect(await failureOf(host.click('s1', '#nothing'))).toContain('Nothing on')
      expect(site.hits.filter((hit) => hit.method !== 'GET' || hit.host === 'localhost')).toEqual([])
      await host.close('s1')
    })

    test('a page reads as markup without scripts, styles or form values, and a selector reads its part', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('reading'))
      await host.navigate('s1', `${site.origin}/controls`)

      const page = await host.read('s1', undefined, 10_000)
      expect(page).toMatchObject({ matched: 1, truncated: false })
      expect(page.text).toContain('<nav class="pagination">')
      expect(page.text).not.toContain('<script')
      expect(page.text).not.toContain('csrf-value')
      const part = await host.read('s1', 'nav.pagination button', 10_000)
      expect(part).toEqual({ text: '<button>2</button>', matched: 1, truncated: false })
      expect(await host.read('s1', undefined, 20)).toMatchObject({ truncated: true })
      await host.close('s1')
    })

    test('a scroll says where the page is and whether it reached the end', async () => {
      const site = fixtureSite()
      const host = await makeHost()
      await host.open('s1', sessionFor('scrolling'))
      await host.navigate('s1', `${site.origin}/invoices`)
      expect(await host.scroll('s1')).toMatchObject({ atEnd: true })
      await host.close('s1')
    })

    test("a hand-over moves a partition's session to another, and leaves the first signed out", async () => {
      const site = fixtureSite()
      const host = await makeHost()
      const members = { url: `${site.origin}/api/members/invoices`, ...GET }
      await host.open('test', sessionFor('handover-test'))
      await host.navigate('test', `${site.origin}/guest`)
      await host.close('test')

      await host.handOver('handover-test', 'handover-source')
      await host.open('source', sessionFor('handover-source'))
      await host.navigate('source', `${site.origin}/gone`)
      expect((await host.fetch('source', members)).status).toBe(200)
      await host.open('again', sessionFor('handover-test'))
      await host.navigate('again', `${site.origin}/gone`)
      expect((await host.fetch('again', members)).status).toBe(401)
      await host.close('source')
      await host.close('again')
    })
  })
}
