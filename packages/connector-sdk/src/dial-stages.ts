import type { Duplex } from 'node:stream'
import { dialFailureOf, type ConnectionStage, type TestStages } from './connection-test.ts'
import type { ConnectorContext, DialAddress } from './connector.ts'
import { addressName } from './declarative/host-rules.ts'
import { dialRouteOf, type DialRoute } from './tunnel-settings.ts'

interface PassedStage {
  stage: ConnectionStage
  message: string
}

function stagesOf(route: DialRoute, { host, port }: DialAddress): PassedStage[] {
  const name = addressName(host, port)
  if (route.kind === 'direct') {
    return [
      { stage: 'name', message: `Found ${host}` },
      { stage: 'port', message: `${name} accepted a connection` },
    ]
  }
  const { bastion, user } = route.tunnel
  const bastionName = addressName(bastion.host, bastion.port)
  return [
    { stage: 'bastion', message: `Reached the bastion ${bastionName}` },
    { stage: 'host-key', message: `The key of ${bastionName} is the one you accepted` },
    { stage: 'bastion-sign-in', message: `Signed in to ${bastionName} as ${user}` },
    { stage: 'forward', message: `${bastionName} forwards connections` },
    { stage: 'port', message: `From the bastion, ${name} accepted a connection` },
  ]
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))

function routeOf(stages: TestStages, config: Record<string, unknown>) {
  try {
    return dialRouteOf(config)
  } catch (error) {
    return stages.fail('bastion', errorText(error))
  }
}

export async function dialedInStages(
  stages: TestStages,
  ctx: Pick<ConnectorContext, 'config' | 'dial'>,
  address: DialAddress,
): Promise<Duplex> {
  const passing = stagesOf(routeOf(stages, ctx.config), address)
  const stream = await ctx.dial(address).catch((error: unknown) => {
    const failure = dialFailureOf(error)
    const stage = failure?.stage ?? passing.at(-1)?.stage
    if (!stage) throw error
    for (const passed of passing.slice(
      0,
      passing.findIndex((known) => known.stage === stage),
    )) {
      stages.pass(passed.stage, passed.message)
    }
    if (failure?.stage === 'host-key') return stages.keyToAccept(failure.hostKey, failure.message)
    return stages.fail(stage, failure?.message ?? errorText(error))
  })
  for (const passed of passing) stages.pass(passed.stage, passed.message)
  return stream
}
