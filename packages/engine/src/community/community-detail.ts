import { configFieldsOf, type ConnectorSpec, type SpecFacts } from '@etlo/connector-sdk'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import { streamSummaries } from '../connectors/registry.ts'
import {
  streamDetailsByName,
  type StreamChildTableDetail,
  type StreamColumnDetail,
} from '../connectors/stream-details.ts'
import type { CommunityConnector } from './community-client.ts'

export interface HeldUnderId {
  localId: string
  version: string
  edited: boolean
}

const DECLARATIVE_CALLS = { hasTest: false, connectionString: null, sourceRead: null }

function communityStreams(spec: ConnectorSpec, facts: SpecFacts) {
  const summaries = streamSummaries(spec, facts)
  const details = streamDetailsByName(spec, facts)

  return summaries.map((summary) => {
    const detail = details[summary.name]
    return {
      ...summary,
      columnList: (detail?.columns ?? []) as StreamColumnDetail[],
      childTables: (detail?.childTables ?? []) as StreamChildTableDetail[],
    }
  })
}

export async function communityDetail({ entry, spec: raw }: CommunityConnector, held: HeldUnderId | null) {
  const { parseConnectorSpec } = await loadDeclarativeSdk()
  const parsed = parseConnectorSpec(raw)
  const declared =
    'spec' in parsed
      ? {
          transport: parsed.spec.transport,
          hosts: parsed.spec.hosts,
          configFields: configFieldsOf(parsed.spec),
          setup: parsed.spec.setup ?? null,
          streams: communityStreams(parsed.spec, parsed.facts),
          hasIcon: parsed.spec.icon !== undefined,
          hasAccount: parsed.spec.account !== undefined,
          hasStreamTemplates: parsed.spec.streamTemplates.length > 0,
          problems: [] as string[],
        }
      : {
          transport: 'http' as const,
          hosts: [],
          configFields: [],
          setup: null,
          streams: [],
          hasIcon: false,
          hasAccount: false,
          hasStreamTemplates: false,
          problems: parsed.problems.map((problem) => problem.message),
        }
  return { ...entry, ...declared, ...DECLARATIVE_CALLS, spec: raw, held }
}

export async function communityIcon({ spec }: CommunityConnector) {
  const { parseConnectorSpec } = await loadDeclarativeSdk()
  const parsed = parseConnectorSpec(spec)
  return { svg: 'spec' in parsed ? (parsed.spec.icon ?? null) : null }
}
