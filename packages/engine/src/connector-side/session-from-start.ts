import { localSession, type Connector, type SessionContextOptions } from '@etlo/connector-sdk'
import { guardedDial } from './guarded-dial.ts'
import { guardedFetch, hostCheck } from './guarded-fetch.ts'
import { throughOf } from './ssh-tunnel.ts'
import { pageTransport, type PageChannel } from './page-channel.ts'
import type { LaunchTarget, SessionStart } from './session-start.ts'

type DeclarativeSdk = typeof import('@etlo/connector-sdk/declarative')
let declarativeSdk: Promise<DeclarativeSdk> | null = null
const loadDeclarative = () => (declarativeSdk ??= import('@etlo/connector-sdk/declarative'))

function sessionForConnector(
  connector: Connector,
  target: LaunchTarget,
  start: SessionStart,
  page?: PageChannel,
) {
  const allowed = { id: connector.id, hosts: start.hosts }
  const options: SessionContextOptions = {
    config: start.config,
    secrets: { ...start.secrets },
    limits: start.limits,
    fetch: (signal) => guardedFetch(allowed, start.guard, signal),
    dial: (signal) => guardedDial(allowed, start.guard, signal, throughOf(start)),
  }
  if (page && target.kind === 'declarative' && target.spec.transport === 'browser') {
    const checkHost = hostCheck(allowed)
    options.fetch = (signal) => pageTransport(page, checkHost, signal).fetch
    options.page = (signal) => pageTransport(page, checkHost, signal).page
  }
  const calls = localSession(connector, options)
  return { ...calls, plannedRequests: () => plannedRequestsOf(target, start.config) }
}

export type StartedSession = ReturnType<typeof sessionForConnector>

export function builtinSessionFromStart(
  target: Extract<LaunchTarget, { kind: 'builtin' }>,
  start: SessionStart,
  builtins: Connector[],
  page?: PageChannel,
): StartedSession {
  const builtin = builtins.find((connector) => connector.id === target.id)
  if (!builtin) {
    throw new Error(
      `Unknown built-in connector "${target.id}": the launcher was given a different set of built-ins than the registry`,
    )
  }
  return sessionForConnector(builtin, target, start, page)
}

export async function sessionFromStart(
  target: LaunchTarget,
  start: SessionStart,
  builtins: Connector[],
  page?: PageChannel,
): Promise<StartedSession> {
  if (target.kind === 'builtin') return builtinSessionFromStart(target, start, builtins, page)
  const { connectorFromSpec } = await loadDeclarative()
  return sessionForConnector(connectorFromSpec(target.spec, target.scripts), target, start, page)
}

async function plannedRequestsOf(target: LaunchTarget, config: Record<string, unknown>) {
  if (target.kind !== 'declarative') return []
  const { plannedRequests } = await loadDeclarative()
  return plannedRequests(target.spec, config)
}
