import { afterEach, describe, expect, test } from 'bun:test'
import { browserHostConformance } from './browser-conformance.ts'
import { fixtureSite, fixtureUser, TestBrowserHost } from './browser-host.ts'
import { cleanup } from './harness.ts'

browserHostConformance('the test host', () => new TestBrowserHost({ user: fixtureUser }))

describe('the fixture site', () => {
  afterEach(cleanup)

  test('holds its port on 127.0.0.1 and ::1, so no other server can answer its address while it runs', async () => {
    const site = fixtureSite()
    const port = Number(new URL(site.origin).port)
    const takenByAnother = (hostname: string) => {
      try {
        void Bun.serve({ hostname, port, fetch: () => new Response('another server') }).stop(true)
        return true
      } catch {
        return false
      }
    }
    expect(['127.0.0.1', '::1'].filter(takenByAnother)).toEqual([])
    expect((await fetch(`${site.origin}/robots.txt`)).status).toBe(404)
    expect((await fetch(`http://localhost:${port}/robots.txt`)).status).toBe(404)
    expect(site.hits.map((hit) => `${hit.host}${hit.path}`)).toEqual([
      '127.0.0.1/robots.txt',
      'localhost/robots.txt',
    ])
  })
})
