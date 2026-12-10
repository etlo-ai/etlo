import { hostAllowed, hostNames, normalizeHost, type HostRule } from '@etlo/connector-sdk'
import { publicFetch } from '../shared/net.ts'
import type { GuardRules } from './session-start.ts'

export function hostCheck(connector: { id: string; hosts: HostRule[] }) {
  const listed = hostNames(connector.hosts).join(', ') || 'none'
  return (hostname: string) => {
    if (!hostAllowed(connector.hosts, hostname)) {
      throw new Error(
        `Connector "${connector.id}" tried to reach ${hostname}, which isn't in its hosts (${listed})`,
      )
    }
  }
}

export function guardedFetch(
  connector: { id: string; hosts: HostRule[] },
  { allowPrivateNetwork, networkAccess }: GuardRules,
  signal?: AbortSignal,
): typeof fetch {
  const checkHost = hostCheck(connector)
  const typed = connector.hosts.filter((allowed) => allowed.kind === 'typed')
  const typedNames = new Set(hostNames(typed))
  const privateHost = (hostname: string) => networkAccess === 'private' && typedNames.has(hostname)
  return (async (input: Request | string | URL, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    const own = init.signal ?? (input instanceof Request ? input.signal : undefined)
    const combined = signal && own && own !== signal ? AbortSignal.any([own, signal]) : (own ?? signal)
    const options = { checkHost, allowPrivateNetwork, privateHost }
    if (!(input instanceof Request)) {
      const { response } = await publicFetch(url, { ...init, signal: combined }, options)
      return response
    }
    checkHost(normalizeHost(new URL(url).hostname))
    const given = await withRequestFields(input, init, combined)
    const { response } = await publicFetch(url, { ...given, signal: combined }, options)
    return response
  }) as typeof fetch
}

async function withRequestFields(request: Request, init: RequestInit, signal: AbortSignal | undefined) {
  const ownBody = init.body === undefined && request.body !== null
  return {
    ...init,
    method: init.method ?? request.method,
    headers: init.headers ?? request.headers,
    body: ownBody ? await unlessStopped(() => request.arrayBuffer(), signal) : init.body,
  }
}

async function unlessStopped<T>(work: () => Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return work()
  signal.throwIfAborted()
  const stopped = Promise.withResolvers<never>()
  stopped.promise.catch(() => {})
  const stop = () => stopped.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([work(), stopped.promise])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
