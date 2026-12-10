import { afterEach, expect, jest, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { TLSSocket } from 'node:tls'
import type { ConnectionTest, ConnectorContext } from '@etlo/connector-sdk'
import { testConnection } from './connection-test.ts'
import { Database, SIGN_IN_WAIT_MS } from './database.ts'

const AUTHORITY = join(import.meta.dir, 'test-authority')
const certificate = (name: string) => readFileSync(join(AUTHORITY, name), 'utf8')
type Answer = 'no TLS' | 'nothing' | { cert: string; key: string }
const CLEARTEXT_PASSWORD = 3

const servers: Server[] = []
const passwordAtStart = process.env.PGPASSWORD
let firstMessage = Promise.withResolvers<void>()

afterEach(() => {
  for (const server of servers.splice(0)) server.close()
  if (passwordAtStart === undefined) delete process.env.PGPASSWORD
  else process.env.PGPASSWORD = passwordAtStart
  firstMessage = Promise.withResolvers<void>()
  jest.useRealTimers()
})

async function serverAskingForAPassword() {
  const sent = Promise.withResolvers<string>()
  const server = createServer((socket: Socket) => {
    socket.once('data', () => {
      const ask = Buffer.alloc(9)
      ask.write('R', 0)
      ask.writeInt32BE(8, 1)
      ask.writeInt32BE(CLEARTEXT_PASSWORD, 5)
      socket.write(ask)
      socket.once('data', (message: Buffer) => {
        sent.resolve(message.subarray(5, message.length - 1).toString())
        socket.destroy()
      })
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { port: (server.address() as AddressInfo).port, sent: sent.promise }
}

function contextFor(
  port: number,
  secrets: Record<string, string>,
  config: Record<string, unknown> = {},
): ConnectorContext {
  return {
    config: { host: 'localhost', port, database: 'd', user: 'u', tls: 'off', tables: ['t'], ...config },
    secrets,
    fetch,
    dial: () =>
      new Promise((resolve, reject) => {
        const socket = connect({ host: '127.0.0.1', port })
        socket.once('connect', () => resolve(socket))
        socket.once('error', reject)
      }),
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

async function fakeTlsServer(answer: Answer) {
  const server = createServer((socket: Socket) => {
    socket.once('data', () => {
      firstMessage.resolve()
      if (answer === 'nothing') return
      if (answer === 'no TLS') {
        socket.end('N')
        return
      }
      socket.write('S')
      const secured = new TLSSocket(socket, { isServer: true, ...answer })
      secured.on('error', () => socket.destroy())
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

const failedOf = (tested: ConnectionTest) => (tested.status === 'failed' ? tested.failed : null)
const stagesOf = (tested: ConnectionTest) => tested.passed.map(({ stage }) => stage)

test("a source with no password signs in with none, never the engine's PGPASSWORD", async () => {
  process.env.PGPASSWORD = 'from-the-engines-environment'
  const { port, sent } = await serverAskingForAPassword()

  await Database.open(contextFor(port, {})).catch(() => null)

  expect(await sent).toBe('')
})

test('a server that offers no TLS fails the TLS stage, saying so and, on this computer, that it can be off', async () => {
  const port = await fakeTlsServer('no TLS')
  const tested = await testConnection(contextFor(port, { password: 'p' }, { tls: 'verified' }))
  expect(stagesOf(tested)).toEqual(['name', 'port'])
  expect(failedOf(tested)).toEqual({
    stage: 'tls',
    message:
      `localhost:${port} doesn't offer TLS, so the connection can't be encrypted: turn on TLS on the server, ` +
      'or set TLS to Off for a database on this computer',
  })
})

test('an expired certificate fails the TLS stage, saying it has expired', async () => {
  const port = await fakeTlsServer({ cert: certificate('expired.crt'), key: certificate('expired.key') })
  const tested = await testConnection(
    contextFor(port, { password: 'p' }, { tls: 'verified', caFile: join(AUTHORITY, 'ca.crt') }),
  )
  expect(failedOf(tested)).toEqual({
    stage: 'tls',
    message: 'The certificate of localhost has expired: whoever runs the server needs to renew it',
  })
})

test('a CA file that holds no certificate fails the TLS stage before anything is sent', async () => {
  const port = await fakeTlsServer('no TLS')
  const tested = await testConnection(
    contextFor(port, { password: 'p' }, { tls: 'verified', caFile: join(AUTHORITY, 'missing.crt') }),
  )
  expect(failedOf(tested)?.stage).toBe('tls')
  expect(failedOf(tested)?.message).toStartWith(`Couldn't read the CA file ${join(AUTHORITY, 'missing.crt')}`)
})

test('a server that accepts the connection and answers nothing fails the test once the sign-in has waited long enough', async () => {
  const port = await fakeTlsServer('nothing')
  jest.useFakeTimers()
  const testing = testConnection(contextFor(port, { password: 'p' }, { tls: 'off' }))
  await firstMessage.promise
  jest.advanceTimersByTime(SIGN_IN_WAIT_MS)
  expect(failedOf(await testing)).toEqual({
    stage: 'sign-in',
    message: expect.stringContaining(`localhost:${port} accepted the connection but answered nothing`),
  })
})

test('a test stopped while a silent server keeps it waiting for TLS ends', async () => {
  const port = await fakeTlsServer('nothing')
  const stop = new AbortController()
  const testing = testConnection({
    ...contextFor(port, { password: 'p' }, { tls: 'verified' }),
    signal: stop.signal,
  })
  await firstMessage.promise
  stop.abort()
  expect((await testing).status).toBe('failed')
})
