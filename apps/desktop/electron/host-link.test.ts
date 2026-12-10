import { afterEach, expect, test } from 'bun:test'
import { failureOf, fixtureSite, TestBrowserHost } from '../../../packages/engine/src/testing/browser-host.ts'
import {
  cleanup,
  onCleanup,
  openTestEngine,
  serveTestEngine,
  until,
} from '../../../packages/engine/src/testing/harness.ts'
import { HostLink, type LinkTarget } from './host-link'

afterEach(cleanup)

class CountingHost extends TestBrowserHost {
  closedAll = 0

  async closeAll() {
    this.closedAll++
  }
}

function fakeSidecar() {
  const listeners = new Set<(engine: LinkTarget) => void>()
  return {
    onChange(listener: (engine: LinkTarget) => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    restart(engine: LinkTarget) {
      for (const listener of listeners) listener(engine)
    },
  }
}

async function servedEngine(token: string) {
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const server = serveTestEngine(engine, token)
  return { engine, target: { url: `http://127.0.0.1:${server.port}`, token } }
}

function link(host: CountingHost, sidecar: ReturnType<typeof fakeSidecar>) {
  const made = new HostLink({ host, engines: sidecar, log: () => {} })
  onCleanup(() => made.close())
  return made
}

test("lends the host to the sidecar's engine, which then drives it through the protocol", async () => {
  const site = fixtureSite()
  const { engine, target } = await servedEngine('launch-token')
  const sidecar = fakeSidecar()
  link(new CountingHost(), sidecar)

  sidecar.restart(target)
  await until(
    () => engine.browserHosts.host,
    (host) => host !== null,
  )
  const host = engine.browserHosts.host!
  const rules = {
    hosts: [{ kind: 'fixed' as const, host: '127.0.0.1' }],
    allowPrivateNetwork: true,
    networkAccess: 'private' as const,
    scriptHosts: [],
    posts: {},
  }
  await host.open('s1', { partition: 'source', rules })
  expect(await host.navigate('s1', `${site.origin}/`)).toEqual({ url: `${site.origin}/`, status: 200 })
  const refused = host.navigate('s1', `http://localhost:${new URL(site.origin).port}/`)
  expect(await failureOf(refused)).toContain("localhost isn't among the connector's hosts")
})

test('follows the sidecar to its restarted engine, closing the sessions the old one had', async () => {
  const first = await servedEngine('first-token')
  const second = await servedEngine('second-token')
  const sidecar = fakeSidecar()
  const host = new CountingHost()
  link(host, sidecar)

  sidecar.restart(first.target)
  await until(
    () => first.engine.browserHosts.connected,
    (connected) => connected,
  )
  sidecar.restart(second.target)
  await until(
    () => [first.engine.browserHosts.connected, second.engine.browserHosts.connected],
    ([old, current]) => !old && current === true,
  )
  expect(host.closedAll).toBe(1)
})

test("refuses a launch token a WebSocket subprotocol can't carry, saying so without the token", async () => {
  const sidecar = fakeSidecar()
  const lines: string[] = []
  const made = new HostLink({
    host: new CountingHost(),
    engines: sidecar,
    log: (_level, message) => lines.push(message),
  })
  onCleanup(() => made.close())
  const token = 'sp ace,comma-secret'
  expect(() => sidecar.restart({ url: 'http://127.0.0.1:9', token })).not.toThrow()
  expect(lines.join('\\n')).toContain('launch token')
  expect(lines.join('\\n')).not.toContain('comma-secret')
})
