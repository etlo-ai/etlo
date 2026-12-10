import { throughATunnel } from '@etlo/connector-sdk/tunnel-settings'
import type { ConnectionTest, ConnectorSummary, DraftInput } from '~/lib/engine'
import type { HostKeySeen } from './host-key-trust'

interface ReadinessRead {
  tunnelled: boolean
  failed: boolean
}

export const bastionKeyTestable = (
  connector: Pick<ConnectorSummary, 'hasTest'>,
  config: Record<string, unknown>,
) => connector.hasTest && throughATunnel(config)

export const keyTestOf = (draft: DraftInput, { tunnelled, failed }: ReadinessRead) =>
  tunnelled && failed ? draft : null

export const keyOffered = (test: ConnectionTest | undefined): HostKeySeen | null =>
  test?.status === 'key-to-accept' ? test.hostKey : null
