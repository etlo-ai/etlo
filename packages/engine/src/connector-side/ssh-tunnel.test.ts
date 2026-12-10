import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer, connect, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Duplex } from 'node:stream'
import { dialFailureOf, type DialHost } from '@etlo/connector-sdk'
import { until } from '../testing/harness.ts'
import { keyPair, testAgent, testBastion, type TestBastion } from '../testing/ssh-bastion.ts'
import { guardedDial, type DialTiming } from './guarded-dial.ts'
import { throughOf } from './ssh-tunnel.ts'

const desktop = { allowPrivateNetwork: false, networkAccess: 'private' as const }

const TIMING: DialTiming = {
  cancelWindowMs: 50,
  connectTimeoutMs: 5_000,
  keepaliveIntervalMs: 15_000,
  keepaliveCountMax: 4,
}

let database: Bun.TCPSocketListener<undefined>
const keys = mkdtempSync(join(tmpdir(), 'etlo-keys-'))
beforeAll(() => {
  database = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: (socket, data) => void socket.write(`heard ${data}`) },
  })
})
afterAll(() => {
  database.stop(true)
  rmSync(keys, { recursive: true, force: true })
})

const opened: { close: () => Promise<void> }[] = []
afterEach(async () => {
  for (const each of opened.splice(0)) await each.close()
})

async function bastionWith(options: Parameters<typeof testBastion>[0]) {
  const bastion = await testBastion(options)
  opened.push(bastion)
  return bastion
}

function keyFile(privateKey: string) {
  const path = join(keys, `key-${Math.random().toString(36).slice(2)}`)
  writeFileSync(path, privateKey, { mode: 0o600 })
  return path
}

interface Tunnelled {
  bastion: Pick<TestBastion, 'port' | 'fingerprint'>
  signIn: Record<string, unknown>
  secrets?: Record<string, string>
  accepted?: string | null
  databasePort?: number
  signal?: AbortSignal
  timing?: DialTiming
  hosts?: DialHost[]
}

function tunnelDial({
  bastion,
  signIn,
  secrets = {},
  accepted,
  databasePort,
  signal,
  timing,
  hosts,
}: Tunnelled) {
  const port = databasePort ?? database.port
  const config = {
    connect: 'ssh-tunnel',
    sshHost: '127.0.0.1',
    sshPort: bastion.port,
    sshUser: 'etlo',
    ...signIn,
  }
  const bastionName = `127.0.0.1:${bastion.port}`
  const hostKeys = accepted === null ? {} : { [bastionName]: accepted ?? bastion.fingerprint }
  const allowed: DialHost[] = hosts ?? [
    { host: 'localhost', kind: 'typed', port },
    { host: '127.0.0.1', kind: 'typed', port: bastion.port },
  ]
  const through = throughOf({ config, secrets, hostKeys, fileAccess: 'process' })
  const dial = guardedDial(
    { id: 'db', hosts: allowed },
    desktop,
    signal ?? new AbortController().signal,
    through,
    timing ?? TIMING,
  )
  return dial({ host: 'localhost', port })
}

function replyTo(stream: Duplex, text: string) {
  return new Promise<string>((resolve, reject) => {
    stream.once('data', (data: Buffer) => resolve(data.toString()))
    stream.once('error', reject)
    stream.write(text)
  })
}

const failureOf = (dialing: Promise<unknown>) => dialing.then(() => null, dialFailureOf)

const PASSWORD = { sshSignIn: 'password' }

describe('the dial through a bastion', () => {
  test("opens one SSH connection and returns a channel to the database's host and port as the stream", async () => {
    const bastion = await bastionWith({ password: 'open sesame' })
    const stream = await tunnelDial({ bastion, signIn: PASSWORD, secrets: { sshPassword: 'open sesame' } })
    expect(await replyTo(stream, 'hello')).toBe('heard hello')
    expect(bastion.forwarded).toEqual([{ host: 'localhost', port: database.port }])
    expect(bastion.connections()).toBe(1)
    stream.destroy()
  })

  test('signs in with an OpenSSH key file, ed25519 or RSA, with or without a passphrase', async () => {
    for (const [type, passphrase] of [
      ['ed25519', undefined],
      ['ed25519', 'correct horse'],
      ['rsa', undefined],
      ['rsa', 'correct horse'],
    ] as const) {
      const pair = keyPair(type, passphrase)
      const bastion = await bastionWith({ publicKeys: [pair.public] })
      const secrets: Record<string, string> = passphrase ? { sshPassphrase: passphrase } : {}
      const signIn = { sshSignIn: 'key-file', sshKeyFile: keyFile(pair.private) }
      const stream = await tunnelDial({ bastion, signIn, secrets })
      expect(await replyTo(stream, `${type} ${passphrase ?? 'plain'}`)).toBe(
        `heard ${type} ${passphrase ?? 'plain'}`,
      )
      stream.destroy()
    }
  }, 30_000)

  test('signs in with the SSH agent, whose key never reaches Etlo', async () => {
    const pair = keyPair('ed25519')
    const agent = await testAgent(pair.private)
    opened.push(agent)
    const bastion = await bastionWith({ publicKeys: [pair.public] })
    const signIn = { sshSignIn: 'agent', sshAgentSocket: agent.socketPath }
    const stream = await tunnelDial({ bastion, signIn })
    expect(await replyTo(stream, 'agent')).toBe('heard agent')
    stream.destroy()
  })

  test("a key file locked with a passphrase that wasn't given, or with the wrong one, says which", async () => {
    const pair = keyPair('ed25519', 'right')
    const bastion = await bastionWith({ publicKeys: [pair.public] })
    const signIn = { sshSignIn: 'key-file', sshKeyFile: keyFile(pair.private) }
    const missing = await failureOf(tunnelDial({ bastion, signIn }))
    expect(missing?.stage).toBe('bastion-sign-in')
    expect(missing?.message).toContain('is locked with a passphrase: enter it as the key passphrase')
    const wrong = await failureOf(tunnelDial({ bastion, signIn, secrets: { sshPassphrase: 'wrong' } }))
    expect(wrong?.message).toContain("The passphrase doesn't open the key file")
  })

  test('a refused sign-in names the methods the bastion takes', async () => {
    const pair = keyPair('ed25519')
    const bastion = await bastionWith({ publicKeys: [pair.public], password: 'right' })
    const failure = await failureOf(
      tunnelDial({ bastion, signIn: PASSWORD, secrets: { sshPassword: 'wrong' } }),
    )
    expect(failure).toEqual({
      stage: 'bastion-sign-in',
      message:
        `127.0.0.1:${bastion.port} refused the sign-in as etlo with the password; it takes a key or a password: ` +
        'check the user and the credentials, or sign in another way',
    })
  })

  test('an unknown host key stops before signing in, with its SHA-256 fingerprint to accept', async () => {
    const bastion = await bastionWith({ password: 'right' })
    const failure = await failureOf(
      tunnelDial({ bastion, signIn: PASSWORD, secrets: { sshPassword: 'right' }, accepted: null }),
    )
    expect(failure?.stage).toBe('host-key')
    expect(bastion.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    expect(failure && 'hostKey' in failure && failure.hostKey).toEqual({
      host: `127.0.0.1:${bastion.port}`,
      fingerprint: bastion.fingerprint,
      accepted: null,
    })
    expect(bastion.forwarded).toEqual([])
  })

  test('a host key that differs from the accepted one fails, saying the key changed', async () => {
    const bastion = await bastionWith({ password: 'right' })
    const accepted = bastion.fingerprint
    await bastion.replaceHostKey()
    const failure = await failureOf(
      tunnelDial({ bastion, signIn: PASSWORD, secrets: { sshPassword: 'right' }, accepted }),
    )
    expect(failure?.stage).toBe('host-key')
    expect(failure?.message).toStartWith(
      `The key of 127.0.0.1:${bastion.port} changed: it was ${accepted} and is now ${bastion.fingerprint}. Nothing was sent.`,
    )
    expect(failure && 'hostKey' in failure && failure.hostKey.accepted).toBe(accepted)
    expect(bastion.forwarded).toEqual([])
  })

  test("a bastion that refuses to forward, and one that can't reach the database, are told apart", async () => {
    const refusing = await bastionWith({ password: 'right', forwards: 'refused' })
    const refused = await failureOf(
      tunnelDial({ bastion: refusing, signIn: PASSWORD, secrets: { sshPassword: 'right' } }),
    )
    expect(refused?.stage).toBe('forward')
    expect(refused?.message).toContain(`refused to forward a connection to localhost:${database.port}`)

    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
    const nowhere = closed.port
    closed.stop(true)
    const bastion = await bastionWith({ password: 'right' })
    const unreached = await failureOf(
      tunnelDial({ bastion, signIn: PASSWORD, secrets: { sshPassword: 'right' }, databasePort: nowhere }),
    )
    expect(unreached?.stage).toBe('port')
    expect(unreached?.message).toStartWith(`From the bastion, localhost:${nowhere} couldn't be reached`)
  })

  test('a bastion nothing listens on fails the bastion stage', async () => {
    const closed = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => {} } })
    const port = closed.port
    closed.stop(true)
    const failure = await failureOf(tunnelDial({ bastion: { port, fingerprint: '' }, signIn: PASSWORD }))
    expect(failure?.stage).toBe('bastion')
    expect(failure?.message).toStartWith(
      `Couldn't reach the bastion: Nothing accepted a connection on 127.0.0.1:${port}`,
    )
  })

  test('a bastion that closes the connection before the handshake finishes fails the bastion stage', async () => {
    const closing = createServer({ allowHalfOpen: true }, (socket) => {
      socket.on('data', () => {})
      socket.end('SSH-2.0-closing\r\n')
    })
    await new Promise<void>((resolve) => closing.listen(0, '127.0.0.1', resolve))
    opened.push({ close: () => new Promise<void>((resolve) => closing.close(() => resolve())) })
    const { port } = closing.address() as AddressInfo
    const failure = await failureOf(tunnelDial({ bastion: { port, fingerprint: '' }, signIn: PASSWORD }))
    expect(failure).toMatchObject({
      stage: 'bastion',
      message: expect.stringContaining('closed the connection before the SSH handshake finished'),
    })
  })

  test("refuses to forward to an address that isn't in the connector's hosts, and to tunnel through one", async () => {
    const bastion = await bastionWith({ password: 'right' })
    const secrets = { sshPassword: 'right' }
    const onlyBastion: DialHost[] = [{ host: '127.0.0.1', kind: 'typed', port: bastion.port }]
    await expect(tunnelDial({ bastion, signIn: PASSWORD, secrets, hosts: onlyBastion })).rejects.toThrow(
      `tried to connect to localhost:${database.port}, which isn't in its hosts`,
    )
    const onlyDatabase: DialHost[] = [{ host: 'localhost', kind: 'typed', port: database.port }]
    await expect(tunnelDial({ bastion, signIn: PASSWORD, secrets, hosts: onlyDatabase })).rejects.toThrow(
      `tried to tunnel through 127.0.0.1:${bastion.port}, which isn't in its hosts`,
    )
    expect(bastion.forwarded).toEqual([])
  })
})

describe('a tunnel that is open', () => {
  test('closes when the call ends', async () => {
    const bastion = await bastionWith({ password: 'right' })
    const call = new AbortController()
    const stream = await tunnelDial({
      bastion,
      signIn: PASSWORD,
      secrets: { sshPassword: 'right' },
      signal: call.signal,
    })
    const closed = new Promise((resolve) => stream.once('close', resolve))
    call.abort(new Error('the sync was stopped'))
    await closed
    await until(bastion.connections, (open) => open === 0)
  })

  test('fails the read when it dies, and the next dial opens a new one', async () => {
    const bastion = await bastionWith({ password: 'right' })
    const secrets = { sshPassword: 'right' }
    const stream = await tunnelDial({ bastion, signIn: PASSWORD, secrets })
    const failed = new Promise<Error>((resolve) => stream.once('error', resolve))
    bastion.dropConnections()
    expect((await failed).message).toStartWith(`The SSH tunnel through 127.0.0.1:${bastion.port} closed`)
    expect(stream.destroyed).toBe(true)
    const again = await tunnelDial({ bastion, signIn: PASSWORD, secrets })
    expect(await replyTo(again, 'again')).toBe('heard again')
    again.destroy()
  })

  test('keepalives notice a bastion that stopped answering, and the stream fails saying the tunnel was lost', async () => {
    const bastion = await bastionWith({ password: 'right' })
    const freezer = await frozenAfterSetup(bastion.port)
    opened.push(freezer)
    const timing = { ...TIMING, keepaliveIntervalMs: 50, keepaliveCountMax: 2 }
    const stream = await tunnelDial({
      bastion: { port: freezer.port, fingerprint: bastion.fingerprint },
      signIn: PASSWORD,
      secrets: { sshPassword: 'right' },
      timing,
    })
    expect(await replyTo(stream, 'before')).toBe('heard before')
    freezer.freeze()
    const failed = await new Promise<Error | undefined>((resolve) => {
      stream.once('error', resolve)
      stream.once('close', () => resolve(undefined))
    })
    expect(failed?.message).toStartWith(`The SSH tunnel through 127.0.0.1:${freezer.port} was lost`)
  })
})

async function frozenAfterSetup(target: number) {
  let frozen = false
  const pairs: Socket[] = []
  const server: Server = createServer((client) => {
    const upstream = connect(target, '127.0.0.1')
    pairs.push(client, upstream)
    client.on('data', (data) => !frozen && upstream.write(data))
    upstream.on('data', (data) => !frozen && client.write(data))
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as { port: number }).port,
    freeze: () => {
      frozen = true
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of pairs) socket.destroy()
        server.close(() => resolve())
      }),
  }
}
