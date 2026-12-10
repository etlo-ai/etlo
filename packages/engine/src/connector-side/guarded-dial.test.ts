import { afterAll, beforeAll, expect, test } from 'bun:test'
import type { Duplex } from 'node:stream'
import { dialFailureOf, type DialHost } from '@etlo/connector-sdk'
import { guardedDial } from './guarded-dial.ts'
import { DIRECTLY } from './ssh-tunnel.ts'

const KEEPALIVES = { keepaliveIntervalMs: 15_000, keepaliveCountMax: 4 }

let server: Bun.TCPSocketListener<undefined>
beforeAll(() => {
  server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      data: (socket, data) => {
        socket.write(`heard ${data}`)
      },
    },
  })
})
afterAll(() => server.stop(true))

const desktop = { allowPrivateNetwork: false, networkAccess: 'private' as const }
const typedAt = (port: number): DialHost[] => [{ host: '127.0.0.1', kind: 'typed', port }]

function replyTo(stream: Duplex, text: string) {
  return new Promise<string>((resolve, reject) => {
    stream.once('data', (data: Buffer) => resolve(data.toString()))
    stream.once('error', reject)
    stream.write(text)
  })
}

test('the dial returns a stream to a confirmed host and port, private ones included on the desktop', async () => {
  const dial = guardedDial({ id: 'db', hosts: typedAt(server.port) }, desktop, new AbortController().signal)
  const stream = await dial({ host: '127.0.0.1', port: server.port })
  expect(await replyTo(stream, 'hello')).toBe('heard hello')
  stream.destroy()
})

test("a call's end closes the connections it dialed", async () => {
  const call = new AbortController()
  const dial = guardedDial({ id: 'db', hosts: typedAt(server.port) }, desktop, call.signal)
  const stream = await dial({ host: '127.0.0.1', port: server.port })
  const closed = new Promise((resolve) => stream.once('close', resolve))
  call.abort(new Error('the sync was stopped'))
  await closed
  expect(stream.destroyed).toBe(true)
})

test('a stopped call may still dial for a moment, to cancel its work on the server, and then that closes too', async () => {
  const call = new AbortController()
  const dial = guardedDial({ id: 'db', hosts: typedAt(server.port) }, desktop, call.signal, DIRECTLY, {
    ...KEEPALIVES,
    cancelWindowMs: 50,
    connectTimeoutMs: 10_000,
  })
  call.abort(new Error('the sync was stopped'))
  const stream = await dial({ host: '127.0.0.1', port: server.port })
  expect(await replyTo(stream, 'cancel')).toBe('heard cancel')
  await new Promise((resolve) => stream.once('close', resolve))
  expect(stream.destroyed).toBe(true)
})

const failureOf = (dialing: Promise<unknown>) => dialing.then(() => null, dialFailureOf)

test("a host name that doesn't resolve fails the name stage, saying to check it", async () => {
  const hosts: DialHost[] = [{ host: 'no-such-database.invalid', kind: 'typed', port: 5432 }]
  const dial = guardedDial({ id: 'db', hosts }, desktop, new AbortController().signal)
  expect(await failureOf(dial({ host: 'no-such-database.invalid', port: 5432 }))).toEqual({
    stage: 'name',
    message: "no-such-database.invalid didn't resolve to an address: check the host name",
  })
})

test('a port nothing listens on fails the port stage', async () => {
  const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
  const port = closed.port
  closed.stop(true)
  const dial = guardedDial({ id: 'db', hosts: typedAt(port) }, desktop, new AbortController().signal)
  const failure = await failureOf(dial({ host: '127.0.0.1', port }))
  expect(failure?.stage).toBe('port')
  expect(failure?.message).toStartWith(`Nothing accepted a connection on 127.0.0.1:${port}`)
})

test("an address that doesn't answer fails the port stage once the connect timeout passes", async () => {
  const hosts: DialHost[] = [{ host: '192.0.2.1', kind: 'typed', port: 5432 }]
  const timing = { ...KEEPALIVES, cancelWindowMs: 50, connectTimeoutMs: 100 }
  const dial = guardedDial({ id: 'db', hosts }, desktop, new AbortController().signal, DIRECTLY, timing)
  const failure = await failureOf(dial({ host: '192.0.2.1', port: 5432 }))
  expect(failure?.stage).toBe('port')
  expect(failure?.message).toMatch(
    /^(192\.0\.2\.1:5432 (didn't answer within 100 ms|can't be reached)|Nothing accepted a connection on 192\.0\.2\.1:5432)/,
  )
})
