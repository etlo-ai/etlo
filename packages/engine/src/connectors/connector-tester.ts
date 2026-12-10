import {
  formatDuration,
  optionFieldKeys,
  testLimits,
  testSession,
  type CallContext,
  type ConnectorTestResult,
  type ResponseShape,
} from '@etlo/connector-sdk'
import type { BrowserHosts } from '../browser/browser-hosts.ts'
import { BrowserHostNeeded } from '../shared/browser-host-needed.ts'
import { loadCommunitySdk, loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import type { ConnectorEntry, ConnectorInfo } from './connector-entries.ts'
import { readsWebsite, runnable, type ConnectorSessions } from './connector-sessions.ts'
import { secretsSavedIn, testSecretsScope, type HostBinding } from './host-binding.ts'

const SHAPE_RECORDS = 100

class SeenRecords {
  private readonly byStream = new Map<
    string,
    { records: unknown[]; paths: Record<string, readonly string[]> }
  >()

  readonly inspect: NonNullable<CallContext['inspect']> = (stream, records, _mapped, paths) => {
    if (!paths) return
    const seen = this.byStream.get(stream) ?? { records: [], paths }
    seen.records.push(...records.slice(0, SHAPE_RECORDS - seen.records.length))
    this.byStream.set(stream, seen)
  }

  async shapes() {
    if (this.byStream.size === 0) return new Map<string, ResponseShape>()
    const { recordedShape } = await loadDeclarativeSdk()
    const shapes = new Map<string, ResponseShape>()
    for (const [stream, { records, paths }] of this.byStream) {
      const shape = recordedShape(records, paths)
      if (shape) shapes.set(stream, shape)
    }
    return shapes
  }
}

export interface ConnectorTestRun {
  config: Record<string, unknown>
  signal?: AbortSignal
  progress?: (line: string) => void
  shapes?: (shapes: Map<string, ResponseShape>) => void
}

export interface ConnectorTesterOptions {
  binding: HostBinding
  browserHosts: BrowserHosts
  sessions: ConnectorSessions
  testTimeMs: number
}

const isEmpty = (value: unknown) =>
  value === undefined || value === '' || (Array.isArray(value) && value.length === 0)

async function communityWarningsOf(entry: ConnectorEntry) {
  if (!entry.spec || !entry.facts) return []
  const { communityProblems } = await loadCommunitySdk()
  return communityProblems(entry.spec, entry.facts).map((problem) => problem.message)
}

export class ConnectorTester {
  private readonly tests = new Map<
    string,
    { latest: ConnectorTestResult; previous: ConnectorTestResult | null }
  >()

  private readonly binding: HostBinding
  private readonly browserHosts: BrowserHosts
  private readonly sessions: ConnectorSessions
  private readonly testTimeMs: number

  constructor(options: ConnectorTesterOptions) {
    this.binding = options.binding
    this.browserHosts = options.browserHosts
    this.sessions = options.sessions
    this.testTimeMs = options.testTimeMs
  }

  history(id: string) {
    return this.tests.get(id)
  }

  forget(id: string) {
    this.tests.delete(id)
  }

  async run(entry: ConnectorEntry, run: ConnectorTestRun) {
    const id = entry.id
    const connector = runnable(entry)
    const communityWarnings = await communityWarningsOf(entry)
    if (readsWebsite(connector.target) && !this.browserHosts.connected) {
      const note = new BrowserHostNeeded(connector.name).message
      return { status: 'needs_desktop_app' as const, note, communityWarnings }
    }
    const missing = await this.missingTestSettings(entry, run.config)
    if (missing.length > 0) {
      const planned = await this.sessions.plannedRequests(entry, run.config)
      return {
        status: 'needs_settings' as const,
        missing,
        note: 'Nothing was fetched: the test needs these settings first. plannedRequests are the first requests it will send.',
        plannedRequests: planned,
        communityWarnings,
      }
    }
    const result = await this.testRun(connector, run)
    this.tests.set(id, { latest: result, previous: this.tests.get(id)?.latest ?? null })
    return { status: 'tested' as const, result, communityWarnings }
  }

  private async missingTestSettings(entry: ConnectorEntry, config: Record<string, unknown>) {
    const saved = await this.binding.saved(testSecretsScope(entry.id), entry)
    const lacking = entry.configFields.filter((field) => {
      if (!field.required) return false
      return field.type === 'secret' ? !saved[field.key] : isEmpty(config[field.key])
    })
    return lacking.map(({ key, label, type, description }) => ({ key, label, type, description }))
  }

  private async testRun(connector: ConnectorInfo, { config, signal, progress, shapes }: ConnectorTestRun) {
    const secrets = secretsSavedIn(testSecretsScope(connector.id))
    const access = await this.binding.access({ connector, config, secrets })
    const outOfTime = this.testTimeLimit()
    const signals = signal ? [signal, outOfTime.signal] : [outOfTime.signal]
    const options = {
      label: `test ${connector.id}`,
      access,
      signal: AbortSignal.any(signals),
      limits: testLimits(),
    }
    const tested = {
      pickers: optionFieldKeys(connector.configFields),
      account: connector.hasAccount,
      progress,
    }
    const seen = readsWebsite(connector.target) && shapes ? new SeenRecords() : null
    try {
      const result = await this.sessions.inSession(connector, options, (session, ctx) =>
        testSession(session, seen ? { ...ctx, inspect: seen.inspect } : ctx, tested),
      )
      if (seen && shapes) shapes(await seen.shapes())
      return result
    } finally {
      outOfTime.clear()
    }
  }

  private testTimeLimit() {
    const controller = new AbortController()
    const limit = formatDuration(this.testTimeMs)
    const reason = new Error(
      `The test ran out of time here: a test may take ${limit} in all. ` +
        'A request that never answers or paging that never ends keeps a test going; check the requests sent here.',
    )
    const timer = setTimeout(() => controller.abort(reason), this.testTimeMs)
    return { signal: controller.signal, clear: () => clearTimeout(timer) }
  }
}
