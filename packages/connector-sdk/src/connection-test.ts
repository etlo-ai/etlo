export type ReadinessLack =
  | { kind: 'server'; message: string }
  | { kind: 'owner-runs'; message: string; statement: string }

export interface StatementToApprove {
  does: string
  statement: string
  runBy: 'etlo' | 'owner'
}

export interface SourceReadiness {
  lacks: ReadinessLack[]
  statements: StatementToApprove[]
}

export type ConnectionStage =
  | 'bastion'
  | 'host-key'
  | 'bastion-sign-in'
  | 'forward'
  | 'name'
  | 'port'
  | 'tls'
  | 'sign-in'
  | 'database'
  | 'server'
  | 'reads'
  | 'replication'

interface StageOutcome {
  stage: ConnectionStage
  message: string
}

type TestNote = { kind: 'note'; message: string } | { kind: 'script'; message: string; script: string }

export interface HostKeySeen {
  host: string
  fingerprint: string
  accepted: string | null
}

export type ConnectionTest =
  | { status: 'passed'; passed: StageOutcome[]; notes: TestNote[] }
  | { status: 'failed'; passed: StageOutcome[]; failed: StageOutcome; notes: TestNote[] }
  | {
      status: 'key-to-accept'
      passed: StageOutcome[]
      failed: StageOutcome
      hostKey: HostKeySeen
      notes: TestNote[]
    }

export interface TestStages {
  pass(stage: ConnectionStage, message: string): void
  fail(stage: ConnectionStage, message: string): never
  keyToAccept(hostKey: HostKeySeen, message: string): never
  note(note: TestNote): void
}

class StageFailed extends Error {
  constructor(
    readonly outcome: StageOutcome,
    readonly hostKey: HostKeySeen | null = null,
  ) {
    super(outcome.message)
  }
}

export async function stagedTest(run: (stages: TestStages) => Promise<void>): Promise<ConnectionTest> {
  const passed: StageOutcome[] = []
  const notes: TestNote[] = []
  const stages: TestStages = {
    pass: (stage, message) => {
      passed.push({ stage, message })
    },
    fail: (stage, message) => {
      throw new StageFailed({ stage, message })
    },
    keyToAccept: (hostKey, message) => {
      throw new StageFailed({ stage: 'host-key', message }, hostKey)
    },
    note: (note) => {
      notes.push(note)
    },
  }
  try {
    await run(stages)
    return { status: 'passed', passed, notes }
  } catch (error) {
    if (!(error instanceof StageFailed)) throw error
    const { outcome: failed, hostKey } = error
    if (hostKey) return { status: 'key-to-accept', passed, failed, hostKey, notes }
    return { status: 'failed', passed, failed, notes }
  }
}

const READY = 'The server is ready for logical replication'

const noteOf = (lack: ReadinessLack): TestNote =>
  lack.kind === 'owner-runs'
    ? { kind: 'script', message: lack.message, script: lack.statement }
    : { kind: 'note', message: lack.message }

export function withReadiness(
  test: Extract<ConnectionTest, { status: 'passed' }>,
  readiness: SourceReadiness,
): ConnectionTest {
  const [first, ...rest] = readiness.lacks
  if (!first) return { ...test, passed: [...test.passed, { stage: 'replication', message: READY }] }
  const notes = first.kind === 'owner-runs' ? [noteOf(first), ...rest.map(noteOf)] : rest.map(noteOf)
  return {
    status: 'failed',
    passed: test.passed,
    failed: { stage: 'replication', message: first.message },
    notes: [...test.notes, ...notes],
  }
}

export function requirePassed(test: ConnectionTest) {
  if (test.status !== 'passed') throw new Error(test.failed.message)
}

export function maskedTest(test: ConnectionTest, mask: (text: string) => string): ConnectionTest {
  const masked = (outcome: StageOutcome) => ({ ...outcome, message: mask(outcome.message) })
  const notes = test.notes.map((note): TestNote =>
    note.kind === 'script'
      ? { ...note, message: mask(note.message), script: mask(note.script) }
      : { ...note, message: mask(note.message) },
  )
  const passed = test.passed.map(masked)
  if (test.status === 'passed') return { status: 'passed', passed, notes }
  if (test.status === 'failed') return { status: 'failed', passed, failed: masked(test.failed), notes }
  return { ...test, passed, failed: masked(test.failed), notes }
}

export type DialStage = Extract<ConnectionStage, 'bastion' | 'bastion-sign-in' | 'forward' | 'name' | 'port'>

const DIAL_STAGES: ReadonlySet<string> = new Set<DialStage>([
  'bastion',
  'bastion-sign-in',
  'forward',
  'name',
  'port',
])

export type DialFailure =
  | { stage: DialStage; message: string }
  | { stage: 'host-key'; message: string; hostKey: HostKeySeen }

const DIAL_FAILED = 'DialFailed'

export function dialFailed(stage: DialStage, message: string) {
  return Object.assign(new Error(message), { name: DIAL_FAILED, stage })
}

export function hostKeyRefused(hostKey: HostKeySeen, message: string) {
  return Object.assign(new Error(message), { name: DIAL_FAILED, stage: 'host-key', hostKey })
}

export function dialFailureOf(error: unknown): DialFailure | null {
  if (!(error instanceof Error) || error.name !== DIAL_FAILED) return null
  const { stage, hostKey } = error as { stage?: unknown; hostKey?: HostKeySeen }
  if (stage === 'host-key' && hostKey) return { stage, message: error.message, hostKey }
  return typeof stage === 'string' && DIAL_STAGES.has(stage)
    ? { stage: stage as DialStage, message: error.message }
    : null
}
