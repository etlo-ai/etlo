import { lookup } from 'node:dns/promises'
import { connect, isIP, type Socket } from 'node:net'
import {
  addressName,
  dialed,
  dialFailed,
  dialFailureOf,
  formatDuration,
  hostName,
  normalizeHost,
  type HostRule,
  type Dial,
  type DialHost,
} from '@etlo/connector-sdk'
import { publicAddresses } from '@etlo/connector-sdk/network'
import type { GuardRules } from './session-start.ts'
import { DIRECTLY, tunnelOpened, type Through, type TunnelTiming } from './ssh-tunnel.ts'

export interface DialTiming extends TunnelTiming {
  cancelWindowMs: number
}

const TIMING: DialTiming = {
  cancelWindowMs: 2_000,
  connectTimeoutMs: 10_000,
  keepaliveIntervalMs: 15_000,
  keepaliveCountMax: 4,
}

const TIMED_OUT = 'ETIMEDOUT'

const UNREACHABLE = new Set(['EHOSTUNREACH', 'ENETUNREACH'])

const codeOf = (error: unknown) => (error instanceof Error ? String((error as { code?: unknown }).code) : '')

function notConnected(error: unknown) {
  const code = codeOf(error)
  return code === 'ECONNREFUSED' || code === TIMED_OUT || UNREACHABLE.has(code)
}

export function guardedDial(
  connector: { id: string; hosts: HostRule[] },
  { allowPrivateNetwork, networkAccess }: GuardRules,
  signal: AbortSignal,
  through: Through = DIRECTLY,
  timing: DialTiming = TIMING,
): Dial {
  const addresses = connector.hosts.filter(dialed)
  const listed = addresses.map(hostName).join(', ') || 'none'
  const mayBePrivate = (allowed: DialHost) =>
    allowPrivateNetwork || (allowed.kind === 'typed' && networkAccess === 'private')
  return async ({ host, port }) => {
    const name = addressName(normalizeHost(host), port)
    const allowed = addresses.find((address) => hostName(address) === name)
    if (!allowed) {
      throw new Error(
        `Connector "${connector.id}" tried to connect to ${name}, which isn't in its hosts (${listed})`,
      )
    }
    const callSignal = signal.aborted ? AbortSignal.timeout(timing.cancelWindowMs) : signal
    const reach = async (address: DialHost) => {
      const targets = mayBePrivate(address)
        ? await addressesOf(address.host)
        : await publicTargetsOf(address.host)
      try {
        return await connected(address, targets, callSignal, timing.connectTimeoutMs)
      } catch (error) {
        throw dialError(error, hostName(address), timing.connectTimeoutMs)
      }
    }
    if (through.kind === 'unusable') throw dialFailed('bastion', through.message)
    if (through.kind === 'direct') return reach(allowed)
    const bastion = addresses.find((address) => hostName(address) === through.access.name)
    if (!bastion) {
      throw new Error(
        `Connector "${connector.id}" tried to tunnel through ${through.access.name}, which isn't in its hosts (${listed})`,
      )
    }
    const socket = await reach(bastion).catch((error: unknown) => {
      throw bastionUnreached(error)
    })
    return tunnelOpened(socket, through.access, { host: allowed.host, port }, callSignal, timing)
  }
}

function bastionUnreached(error: unknown) {
  const failure = dialFailureOf(error)
  if (!failure) return error
  return dialFailed('bastion', `Couldn't reach the bastion: ${failure.message}`)
}

async function addressesOf(host: string) {
  if (isIP(host)) return [host]
  try {
    const found = await lookup(host, { all: true })
    return found.map(({ address }) => address)
  } catch {
    throw dialFailed('name', `${host} didn't resolve to an address: check the host name`)
  }
}

async function publicTargetsOf(host: string) {
  try {
    return await publicAddresses(host)
  } catch (error) {
    const code = codeOf(error)
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME' || code === 'EAI_FAIL') {
      throw dialFailed('name', `${host} didn't resolve to an address: check the host name`)
    }
    throw error
  }
}

function dialError(error: unknown, name: string, connectTimeoutMs: number) {
  const code = codeOf(error)
  if (code === 'ECONNREFUSED') {
    return dialFailed(
      'port',
      `Nothing accepted a connection on ${name}: check the port, and that the server is running and listens on that address`,
    )
  }
  if (code === TIMED_OUT) {
    return dialFailed(
      'port',
      `${name} didn't answer within ${formatDuration(connectTimeoutMs)}: check the port, and that no firewall or allowlist keeps this machine out`,
    )
  }
  if (UNREACHABLE.has(code)) {
    return dialFailed(
      'port',
      `${name} can't be reached from this machine: check the address, and your network or VPN`,
    )
  }
  return error
}

async function connected(
  { host, port }: DialHost,
  targets: string[],
  signal: AbortSignal,
  connectTimeoutMs: number,
) {
  for (const [i, target] of targets.entries()) {
    try {
      return await opened(target, port, signal, connectTimeoutMs)
    } catch (error) {
      if (i === targets.length - 1 || !notConnected(error)) throw error
    }
  }
  throw dialFailed('name', `${host} resolved to no address to connect to: check the host name`)
}

function opened(host: string, port: number, signal: AbortSignal, connectTimeoutMs: number) {
  signal.throwIfAborted()
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host, port })
    const failed = (error: unknown) => {
      clearTimeout(timer)
      reject(error)
    }
    const timer = setTimeout(() => {
      failed(Object.assign(new Error(`connect ${TIMED_OUT}`), { code: TIMED_OUT }))
      socket.destroy()
    }, connectTimeoutMs)
    const abort = () => {
      failed(signal.reason)
      socket.destroy()
    }
    signal.addEventListener('abort', abort, { once: true })
    socket.once('close', () => signal.removeEventListener('abort', abort))
    socket.once('error', failed)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.off('error', failed)
      resolve(socket)
    })
  })
}
