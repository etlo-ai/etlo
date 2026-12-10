import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import {
  addressName,
  dialFailed,
  dialRouteOf,
  formatDuration,
  hostKeyRefused,
  normalizeHost,
  SSH_PASSPHRASE_KEY,
  SSH_PASSWORD_KEY,
  type DialAddress,
  type Tunnel,
} from '@etlo/connector-sdk'
import type {
  AuthenticationType,
  AnyAuthMethod,
  AuthHandlerMiddleware,
  Client,
  ClientChannel,
  ParsedKey,
} from 'ssh2'
import type { FileAccess, SessionStart } from './session-start.ts'

type KeyParser = (key: Buffer, passphrase?: string) => ParsedKey | Error

const sshLoadedOnlyForATunnel = () => import('ssh2')

export interface TunnelAccess {
  tunnel: Tunnel
  name: string
  password: string | null
  passphrase: string | null
  agentSocket: string | null
  fileAccess: FileAccess
  acceptedKey: string | null
}

export type Through =
  | { kind: 'direct' }
  | { kind: 'tunnel'; access: TunnelAccess }
  | { kind: 'unusable'; message: string }

export const DIRECTLY: Through = { kind: 'direct' }

export interface TunnelTiming {
  connectTimeoutMs: number
  keepaliveIntervalMs: number
  keepaliveCountMax: number
}

type Environment = Record<string, string | undefined>

export function throughOf(
  {
    config,
    secrets,
    hostKeys,
    fileAccess,
  }: Pick<SessionStart, 'config' | 'secrets' | 'hostKeys' | 'fileAccess'>,
  env: Environment = process.env,
): Through {
  let route
  try {
    route = dialRouteOf(config)
  } catch (error) {
    return { kind: 'unusable', message: error instanceof Error ? error.message : String(error) }
  }
  if (route.kind === 'direct') return DIRECTLY
  const { tunnel } = route
  const name = addressName(normalizeHost(tunnel.bastion.host), tunnel.bastion.port)
  const machineAgent = fileAccess === 'process' ? (env.SSH_AUTH_SOCK ?? null) : null
  const agentSocket = tunnel.signIn.method === 'agent' ? (tunnel.signIn.socket ?? machineAgent) : null
  return {
    kind: 'tunnel',
    access: {
      tunnel,
      name,
      password: secrets[SSH_PASSWORD_KEY] ?? null,
      passphrase: secrets[SSH_PASSPHRASE_KEY] ?? null,
      agentSocket,
      fileAccess,
      acceptedKey: hostKeys[name] ?? null,
    },
  }
}

const fingerprintOf = (key: Buffer) =>
  `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`

const signInFailed = (message: string) => dialFailed('bastion-sign-in', message)

function keyFileText({ tunnel, passphrase }: TunnelAccess, keyFile: string, parseKey: KeyParser) {
  let text: Buffer
  try {
    text = readFileSync(keyFile)
  } catch (error) {
    throw signInFailed(
      `Couldn't read the key file ${keyFile}: ${error instanceof Error ? error.message : error}`,
    )
  }
  const parsed = parseKey(text, passphrase ?? undefined)
  if (!(parsed instanceof Error)) return text
  if (/no passphrase given/.test(parsed.message)) {
    throw signInFailed(`The key file ${keyFile} is locked with a passphrase: enter it as the key passphrase`)
  }
  if (/bad passphrase/.test(parsed.message)) {
    throw signInFailed(`The passphrase doesn't open the key file ${keyFile}: check the key passphrase`)
  }
  throw signInFailed(
    `${keyFile} isn't a private key Etlo can read: give an OpenSSH or PEM private key for ${tunnel.user}, ` +
      `such as ~/.ssh/id_ed25519, not its .pub file (${parsed.message})`,
  )
}

function firstMethod(access: TunnelAccess, parseKey: KeyParser): AnyAuthMethod {
  const { tunnel } = access
  const username = tunnel.user
  const { signIn } = tunnel
  if (signIn.method === 'key-file') {
    return {
      type: 'publickey',
      username,
      key: keyFileText(access, signIn.keyFile, parseKey),
      passphrase: access.passphrase ?? undefined,
    }
  }
  if (signIn.method === 'agent') {
    if (!access.agentSocket && access.fileAccess === 'uploads') {
      throw signInFailed(
        "This Etlo is served to others, so it doesn't sign in with the SSH agent of the machine it runs on: " +
          "enter the agent's socket, a file in the workspace's uploads folder, or sign in with a key file",
      )
    }
    if (!access.agentSocket) {
      throw signInFailed(
        "No SSH agent was found for Etlo (SSH_AUTH_SOCK isn't set where Etlo runs): enter the agent's socket, " +
          'or sign in with a key file',
      )
    }
    return { type: 'agent', username, agent: access.agentSocket }
  }
  if (access.password === null) throw signInFailed('Enter the bastion password, or sign in another way')
  return { type: 'password', username, password: access.password }
}

const METHOD_NAMES: Record<string, string> = {
  publickey: 'a key',
  password: 'a password',
  'keyboard-interactive': 'a typed answer (keyboard-interactive)',
  hostbased: 'host-based sign-in',
}

const signInWith = (access: TunnelAccess) =>
  ({ 'key-file': 'the key file', agent: "the SSH agent's keys", password: 'the password' })[
    access.tunnel.signIn.method
  ]

function refusedSignIn(access: TunnelAccess, offered: string[]) {
  const offers = offered.map((method) => METHOD_NAMES[method] ?? method)
  const what = offers.length ? `; it takes ${offers.join(' or ')}` : ''
  return signInFailed(
    `${access.name} refused the sign-in as ${access.tunnel.user} with ${signInWith(access)}${what}: check the user ` +
      'and the credentials, or sign in another way',
  )
}

// oxlint-disable-next-line etlo/no-double-cast -- ssh2 authHandler expects `false` to stop trying, typed as `never`
const stopTrying = (next: (method: never) => void) => next(false as never)

class SignIn {
  offered: string[] = []
  private answeredPrompts = false

  constructor(
    private readonly access: TunnelAccess,
    private readonly parseKey: KeyParser,
  ) {}

  readonly handler: AuthHandlerMiddleware = (authsLeft, _partial, next) => {
    const left = authsLeft as AuthenticationType[] | null
    if (left === null) return next(firstMethod(this.access, this.parseKey))
    this.offered = left
    const { password } = this.access
    if (password !== null && !this.answeredPrompts && left.includes('keyboard-interactive')) {
      this.answeredPrompts = true
      return next({
        type: 'keyboard-interactive',
        username: this.access.tunnel.user,
        prompt: (
          _name: string,
          _instructions: string,
          _language: string,
          prompts: unknown[],
          finish: (answers: string[]) => void,
        ) => finish(prompts.map(() => password)),
      })
    }
    stopTrying(next)
  }
}

class HostKeyCheck {
  seen: string | null = null

  constructor(private readonly access: TunnelAccess) {}

  readonly verifier = (key: Buffer) => {
    const fingerprint = fingerprintOf(key)
    if (fingerprint === this.access.acceptedKey) return true
    this.seen = fingerprint
    return false
  }

  refusal(fingerprint: string) {
    const { name, acceptedKey } = this.access
    const hostKey = { host: name, fingerprint, accepted: acceptedKey }
    if (acceptedKey === null) {
      return hostKeyRefused(
        hostKey,
        `${name} showed a key Etlo hasn't seen before (${fingerprint}). Nothing was sent: accept it with the ` +
          "connection test once you've checked it is the bastion's",
      )
    }
    return hostKeyRefused(
      hostKey,
      `The key of ${name} changed: it was ${acceptedKey} and is now ${fingerprint}. Nothing was sent. If the ` +
        "bastion's key was replaced on purpose, accept the new one in the source's settings; if not, someone may " +
        'be between this computer and the bastion',
    )
  }
}

function handshakeError(error: Error & { level?: string }, access: TunnelAccess, timing: TunnelTiming) {
  if (error.level === 'client-timeout') {
    return dialFailed(
      'bastion',
      `${access.name} didn't finish the SSH handshake within ${formatDuration(timing.connectTimeoutMs)}: check ` +
        "that the port is the bastion's SSH port",
    )
  }
  return dialFailed(
    'bastion',
    `${access.name} accepted the connection but the SSH handshake failed (${error.message}): check that the port ` +
      "is the bastion's SSH port",
  )
}

const closedEarly = (access: TunnelAccess) =>
  dialFailed(
    'bastion',
    `${access.name} closed the connection before the SSH handshake finished: check that the port is the bastion's ` +
      'SSH port, and that the bastion lets this machine in',
  )

const ADMINISTRATIVELY_PROHIBITED = 1

const CONNECT_FAILED = 2

function forwardError(error: Error & { reason?: number }, access: TunnelAccess, target: DialAddress) {
  const name = addressName(target.host, target.port)
  const said = error.message.replace(/^\(SSH\) Channel open failure:\s*/, '').trim()
  const because = said ? ` (${said})` : ''
  if (error.reason === CONNECT_FAILED) {
    return dialFailed(
      'port',
      `From the bastion, ${name} couldn't be reached${because}: check the database's host and port as the bastion ` +
        'sees them, and that the database lets the bastion in',
    )
  }
  if (error.reason === ADMINISTRATIVELY_PROHIBITED) {
    return dialFailed(
      'forward',
      `${access.name} refused to forward a connection to ${name}${because}: the bastion has to allow TCP forwarding ` +
        `for ${access.tunnel.user} (AllowTcpForwarding in its sshd_config)`,
    )
  }
  return dialFailed(
    'forward',
    `${access.name} didn't forward a connection to ${name}${because}: check that the bastion allows TCP ` +
      `forwarding for ${access.tunnel.user}, and that it can reach ${name}`,
  )
}

export async function tunnelOpened(
  socket: Socket,
  access: TunnelAccess,
  target: DialAddress,
  signal: AbortSignal,
  timing: TunnelTiming,
) {
  const ssh = await sshLoadedOnlyForATunnel()
  const client = new ssh.Client()
  const signIn = new SignIn(access, ssh.utils.parseKey)
  const hostKey = new HostKeyCheck(access)
  const closeAll = () => {
    client.end()
    socket.destroy()
  }
  return new Promise<Duplex>((resolve, reject) => {
    const failed = (error: unknown) => {
      closeAll()
      reject(error)
    }
    const abort = () => failed(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    client.once('close', () => {
      signal.removeEventListener('abort', abort)
      reject(closedEarly(access))
    })
    const handshakeFailed = (error: Error & { level?: string }) => {
      if (hostKey.seen) return failed(hostKey.refusal(hostKey.seen))
      if (error.level === 'client-authentication') return failed(refusedSignIn(access, signIn.offered))
      if (error.name === 'DialFailed') return failed(error)
      failed(handshakeError(error, access, timing))
    }
    client.once('error', handshakeFailed)
    client.once('ready', () => {
      client.forwardOut('127.0.0.1', 0, target.host, target.port, (error, channel) => {
        if (error) return failed(forwardError(error, access, target))
        client.off('error', handshakeFailed)
        resolve(openChannel(client, channel, access, signal))
      })
    })
    try {
      client.connect({
        sock: socket,
        username: access.tunnel.user,
        hostVerifier: hostKey.verifier,
        authHandler: signIn.handler,
        readyTimeout: timing.connectTimeoutMs,
        keepaliveInterval: timing.keepaliveIntervalMs,
        keepaliveCountMax: timing.keepaliveCountMax,
      })
    } catch (error) {
      failed(error)
    }
  })
}

class TunnelStream extends Duplex {
  constructor(
    private readonly channel: ClientChannel,
    private readonly closeTunnel: () => void,
  ) {
    super()
    channel.on('data', (data: Buffer) => {
      if (!this.push(data)) channel.pause()
    })
    channel.once('end', () => this.push(null))
  }

  override _read() {
    this.channel.resume()
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
    this.channel.write(chunk, done)
  }

  override _final(done: (error?: Error | null) => void) {
    this.channel.end()
    done()
  }

  override _destroy(error: Error | null, done: (error?: Error | null) => void) {
    this.channel.close()
    this.closeTunnel()
    done(error)
  }

  setNoDelay() {
    return this
  }

  setKeepAlive() {
    return this
  }

  setTimeout() {
    return this
  }

  ref() {
    return this
  }

  unref() {
    return this
  }
}

function openChannel(client: Client, channel: ClientChannel, access: TunnelAccess, signal: AbortSignal) {
  const stream = new TunnelStream(channel, () => client.end())
  let lost: Error | null = null
  client.on('error', (error) => {
    lost = new Error(
      `The SSH tunnel through ${access.name} was lost (${error.message}): the next sync opens a new one`,
    )
  })
  client.once('close', () => {
    stream.destroy(
      lost ?? new Error(`The SSH tunnel through ${access.name} closed: the next sync opens a new one`),
    )
  })
  channel.once('close', () => stream.destroy())
  const abort = () => stream.destroy()
  if (signal.aborted) abort()
  else signal.addEventListener('abort', abort, { once: true })
  stream.once('close', () => signal.removeEventListener('abort', abort))
  return stream
}
