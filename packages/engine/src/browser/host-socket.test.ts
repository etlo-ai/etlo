import { afterEach, describe, expect, test } from 'bun:test'
import type { Server, ServerWebSocket } from 'bun'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tokenAuthenticator } from '../auth/principal.ts'
import { MetaDatabase } from '../db/meta/index.ts'
import { TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, onCleanup, owner, silentLogger } from '../testing/harness.ts'
import { BrowserHosts } from './browser-hosts.ts'
import { hostSocketHandlers, upgradeHost, type HostSocketData } from './host-socket.ts'
import { HOST_CONNECTED, HOST_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from './protocol.ts'

afterEach(cleanup)

async function openHosts() {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-host-socket-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const meta = MetaDatabase.open(join(dir, 'meta.sqlite'))
  onCleanup(() => meta.close())
  return new BrowserHosts(meta.partitions, silentLogger)
}

function fakeServer(upgradeResult = true) {
  let upgraded = 0
  const server = {
    upgrade() {
      upgraded++
      return upgradeResult
    },
  } as unknown as Server<HostSocketData>
  return { server, upgrades: () => upgraded }
}

describe('host-socket upgrade and race protection', () => {
  const launchToken = tokenAuthenticator('secret-launch', owner.subject)

  test('refuses upgrade when HOST_PROTOCOL is missing, token is missing, or launchToken is undefined', async () => {
    const hosts = await openHosts()
    const { server, upgrades } = fakeServer(true)

    const missingProtocol = new Request('http://127.0.0.1/host', {
      headers: { 'sec-websocket-protocol': `${TOKEN_PROTOCOL_PREFIX}secret-launch` },
    })
    expect((await upgradeHost(missingProtocol, server, hosts, launchToken))?.status).toBe(401)

    const missingToken = new Request('http://127.0.0.1/host', {
      headers: { 'sec-websocket-protocol': HOST_PROTOCOL },
    })
    expect((await upgradeHost(missingToken, server, hosts, launchToken))?.status).toBe(401)

    const validRequest = new Request('http://127.0.0.1/host', {
      headers: { 'sec-websocket-protocol': `${HOST_PROTOCOL}, ${TOKEN_PROTOCOL_PREFIX}secret-launch` },
    })
    expect((await upgradeHost(validRequest, server, hosts, undefined))?.status).toBe(401)
    expect(upgrades()).toBe(0)

    expect(await upgradeHost(validRequest, server, hosts, launchToken)).toBeUndefined()
    expect(upgrades()).toBe(1)

    const { server: nonWsServer } = fakeServer(false)
    expect((await upgradeHost(validRequest, nonWsServer, hosts, launchToken))?.status).toBe(400)

    hosts.connect(new TestBrowserHost())
    expect((await upgradeHost(validRequest, server, hosts, launchToken))?.status).toBe(409)
  })

  test('closes a racing WebSocket open with 4409 when another host is already connected', async () => {
    const hosts = await openHosts()
    const first = new TestBrowserHost()
    hosts.connect(first)

    const sent: string[] = []
    const closed: [number | undefined, string | undefined][] = []
    const ws = {
      data: { hosts } as HostSocketData,
      send(text: string) {
        sent.push(text)
      },
      close(code?: number, reason?: string) {
        closed.push([code, reason])
      },
    } as unknown as ServerWebSocket<HostSocketData>

    await hostSocketHandlers.open?.(ws)
    expect(closed).toEqual([[4409, 'A browser host is connected already']])
    expect(sent).toEqual([])
    expect(ws.data.host).toBeUndefined()
    expect(ws.data.disconnect).toBeUndefined()
    expect(hosts.host).toBe(first)

    const freshHosts = await openHosts()
    const freshSent: string[] = []
    const freshClosed: [number | undefined, string | undefined][] = []
    const freshWs = {
      data: { hosts: freshHosts } as HostSocketData,
      send(text: string) {
        freshSent.push(text)
      },
      close(code?: number, reason?: string) {
        freshClosed.push([code, reason])
      },
    } as unknown as ServerWebSocket<HostSocketData>

    await hostSocketHandlers.open?.(freshWs)
    expect(freshClosed).toEqual([])
    expect(freshSent).toEqual([HOST_CONNECTED])
    expect(freshHosts.connected).toBe(true)

    await hostSocketHandlers.close?.(freshWs, 1000, '')
    expect(freshHosts.connected).toBe(false)
  })
})
