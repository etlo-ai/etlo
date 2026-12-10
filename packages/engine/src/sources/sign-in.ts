import { errorMessage, isSignInNeeded, redact, type CallContext } from '@etlo/connector-sdk'
import { secretsSavedIn, type HostBinding } from '../connectors/host-binding.ts'
import { readsWebsite, type ConnectorRegistry } from '../connectors/registry.ts'
import type { SyncService } from '../sync/sync-service.ts'
import type { Workspace } from '../workspace/workspace.ts'

export type SignInResult = { signedIn: true } | { signedIn: false; reason: string }

export interface SourceSignInOptions {
  workspace: Workspace
  connectors: ConnectorRegistry
  binding: HostBinding
  onSignedIn: (sourceId: string) => void
  syncs: SyncService
}

export class SourceSignIn {
  constructor(private readonly options: SourceSignInOptions) {}

  async signIn(id: string, by: string, signal: AbortSignal): Promise<SignInResult> {
    const { workspace, connectors, binding, onSignedIn, syncs } = this.options
    const source = await workspace.source(id)
    if (!source) throw new Error(`Unknown source "${id}"`)
    const connector = await connectors.get(source.connector)
    if (!readsWebsite(connector.target)) {
      throw new Error(`${source.name} reads no website, so there is nothing to sign in to`)
    }
    const access = await binding.access({ connector, config: source.config, secrets: secretsSavedIn(id) })
    const options = { label: id, access, signal, browserPartition: id }
    await connectors.showSignIn(connector, options)
    const failure = await connectors.inSession(connector, options, checkFailure)
    if (failure) return { signedIn: false, reason: failure }
    onSignedIn(id)
    await syncs.startSync(id, by)
    return { signedIn: true }
  }
}

async function checkFailure(session: { check(ctx: CallContext): Promise<void> }, ctx: CallContext) {
  try {
    await session.check(ctx)
  } catch (error) {
    if (isSignInNeeded(error)) {
      return redact(errorMessage(error), ctx.secrets)
    }
  }
  return null
}
