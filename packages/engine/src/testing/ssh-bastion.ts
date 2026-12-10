import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AgentProtocol,
  type AuthenticationType,
  Server,
  utils,
  type Connection,
  type ParsedKey,
  type PublicKeyAuthContext,
} from 'ssh2'

type BastionForwards = 'allowed' | 'refused'

export interface BastionOptions {
  password?: string
  publicKeys?: string[]
  forwards?: BastionForwards
}

interface Forwarded {
  host: string
  port: number
}

export interface TestBastion {
  port: number
  fingerprint: string
  forwarded: Forwarded[]
  connections: () => number
  mostConnectionsAtOnce: () => number
  replaceHostKey(): Promise<void>
  dropConnections(): void
  close(): Promise<void>
}

function parsed(key: string, passphrase?: string): ParsedKey {
  const result = utils.parseKey(key, passphrase)
  if (result instanceof Error) throw result
  return Array.isArray(result) ? result[0]! : result
}

const fingerprintOf = (publicKey: string) =>
  `SHA256:${createHash('sha256').update(parsed(publicKey).getPublicSSH()).digest('base64').replace(/=+$/, '')}`

function generatedMaybeMalformed(type: 'ed25519' | 'rsa', passphrase?: string) {
  const encrypted = passphrase ? { passphrase, cipher: 'aes256-ctr', rounds: 1 } : undefined
  if (type === 'rsa') return utils.generateKeyPairSync('rsa', { bits: 2048, ...encrypted })
  return encrypted ? utils.generateKeyPairSync('ed25519', encrypted) : utils.generateKeyPairSync('ed25519')
}

const GENERATION_TRIES = 20

export function keyPair(type: 'ed25519' | 'rsa', passphrase?: string) {
  for (let tries = 0; tries < GENERATION_TRIES; tries++) {
    const pair = generatedMaybeMalformed(type, passphrase)
    if (!(utils.parseKey(pair.private, passphrase) instanceof Error)) return pair
  }
  throw new Error(`ssh2 made no readable ${type} key in ${GENERATION_TRIES} tries`)
}

function allowsKey(allowed: ParsedKey[], ctx: PublicKeyAuthContext) {
  const key = allowed.find((candidate) => candidate.getPublicSSH().equals(ctx.key.data))
  if (!key) return false
  if (!ctx.signature || !ctx.blob) return true
  return key.verify(ctx.blob, ctx.signature, ctx.hashAlgo)
}

export async function testBastion({ password, publicKeys = [], forwards = 'allowed' }: BastionOptions = {}) {
  const allowed = publicKeys.map((key) => parsed(key))
  const offered: AuthenticationType[] = [
    ...(publicKeys.length ? (['publickey'] as const) : []),
    ...(password ? (['password'] as const) : []),
  ]
  const forwarded: Forwarded[] = []
  const connections = new Set<Connection>()
  let mostAtOnce = 0
  const sockets = new Set<Socket>()

  function forward(client: Connection) {
    client.on('tcpip', (accept, reject, info) => {
      forwarded.push({ host: info.destIP, port: info.destPort })
      const socket = connect(info.destPort, info.destIP)
      socket.once('error', () => reject())
      socket.once('connect', () => {
        sockets.add(socket)
        const channel = accept()
        channel.pipe(socket).pipe(channel)
        channel.on('error', () => socket.destroy())
        socket.on('close', () => {
          sockets.delete(socket)
          channel.destroy()
        })
      })
    })
  }

  function serving(hostKey: string) {
    return new Server({ hostKeys: [hostKey] }, (client) => {
      connections.add(client)
      mostAtOnce = Math.max(mostAtOnce, connections.size)
      client.on('close', () => connections.delete(client))
      client.on('error', () => {})
      client.on('authentication', (ctx) => {
        if (ctx.method === 'password' && password !== undefined && ctx.password === password) {
          return ctx.accept()
        }
        if (ctx.method === 'publickey' && allowsKey(allowed, ctx)) return ctx.accept()
        ctx.reject(offered)
      })
      client.on('ready', () => {
        if (forwards === 'allowed') forward(client)
      })
    })
  }

  const listening = (server: Server, port: number) =>
    new Promise<Server>((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)))

  const first = keyPair('ed25519')
  let server = await listening(serving(first.private), 0)
  const bastion: TestBastion = {
    port: (server.address() as { port: number }).port,
    fingerprint: fingerprintOf(first.public),
    forwarded,
    connections: () => connections.size,
    mostConnectionsAtOnce: () => mostAtOnce,
    async replaceHostKey() {
      bastion.dropConnections()
      await new Promise((resolve) => server.close(resolve))
      const next = keyPair('ed25519')
      server = await listening(serving(next.private), bastion.port)
      bastion.fingerprint = fingerprintOf(next.public)
    },
    dropConnections() {
      for (const connection of connections) connection.end()
      for (const socket of sockets) socket.destroy()
    },
    close: async () => {
      bastion.dropConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
  return bastion
}

export async function testAgent(privateKey: string) {
  const key = parsed(privateKey)
  const dir = mkdtempSync(join(tmpdir(), 'etlo-agent-'))
  const socketPath = join(dir, 'agent.sock')
  const server = createServer((socket) => {
    const protocol = new AgentProtocol(false)
    protocol.on('identities', (request) => protocol.getIdentitiesReply(request, [key]))
    protocol.on('sign', (request, _publicKey, data, options) => {
      protocol.signReply(request, key.sign(data, options?.hash))
    })
    socket.pipe(protocol).pipe(socket)
    socket.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(socketPath, resolve))
  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve) =>
        server.close(() => {
          rmSync(dir, { recursive: true, force: true })
          resolve()
        }),
      ),
  }
}
