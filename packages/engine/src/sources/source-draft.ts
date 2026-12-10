import {
  errorMessage,
  formatDuration,
  HttpError,
  maskedTest,
  redact,
  type CallContext,
  type LeftInSource,
  type ReadinessLack,
  type ReplicationNames,
  type SourceReadiness,
} from '@etlo/connector-sdk'
import type { ConnectorSession } from '../connector-process/launcher.ts'
import { secretsSavedIn, type HostBinding, type SessionAccess } from '../connectors/host-binding.ts'
import { readsWholeSource, type ConnectorInfo, type ConnectorRegistry } from '../connectors/registry.ts'
import type { SourceDef } from '../shared/types.ts'

type LeftBehind = ({ kind: 'statement' } & LeftInSource) | { kind: 'unchecked'; what: string }

type CleanUp = () => Promise<LeftBehind[]>

export const NOTHING_TO_CLEAN_UP: CleanUp = async () => []

export type DraftReadOutcome<Loaded> =
  | ({ status: 'loaded' } & Loaded)
  | { status: 'refused'; httpStatus: number; message: string }
  | { status: 'failed'; message: string }

const NAME_CHARACTERS = 12

export const namesTaken = (name: string, source: string) =>
  `The replication slot or publication ${name} is the one source ${source} reads through, so approving it here ` +
  'would drop it there: check what the server allows again, and approve the statements with the names it shows.'

const noAnswerWithin = (ms: number) => `the database didn't answer within ${formatDuration(ms)}`

const uncheckedLeft = (connector: ConnectorInfo, { slot, publication }: ReplicationNames, why: string) =>
  `Etlo couldn't run the ${connector.name} connector to drop the replication slot ${slot} and the publication ` +
  `${publication} (${why}), so they may still be in the database: drop them there.`

export async function prepareReplicationCleanUp(options: {
  connector: ConnectorInfo
  source: SourceDef
  binding: HostBinding
  connectors: ConnectorRegistry
  cleanUpTimeMs: number
}): Promise<CleanUp> {
  const { connector, source, binding, connectors, cleanUpTimeMs } = options
  if (!readsWholeSource(connector, source.config)) return NOTHING_TO_CLEAN_UP
  const approval = await binding.approvedReplication(source.id, { connector, config: source.config })
  if (approval.status !== 'approved') return NOTHING_TO_CLEAN_UP
  const { names } = approval
  const unchecked = (why: string): LeftBehind[] => [
    { kind: 'unchecked', what: uncheckedLeft(connector, names, why) },
  ]
  const access = await binding
    .access({ connector, config: source.config, secrets: secretsSavedIn(source.id) })
    .catch((error: unknown) => new Error(errorMessage(error)))
  if (access instanceof Error) return async () => unchecked(redact(access.message, {}))
  return async () => {
    const signal = AbortSignal.timeout(cleanUpTimeMs)
    try {
      return await connectors.inSession(
        connector,
        { label: source.id, access, signal },
        async (session, ctx) => {
          const left = await session.cleanUp(ctx, { names })
          return left.map((leftover) => ({
            kind: 'statement' as const,
            ...leftover,
            what: redact(leftover.what, ctx.secrets),
            statement: redact(leftover.statement, ctx.secrets),
          }))
        },
      )
    } catch (error) {
      const why = signal.aborted ? noAnswerWithin(cleanUpTimeMs) : errorMessage(error)
      return unchecked(redact(why, access.secrets))
    }
  }
}

export function replicationNamesOf(
  access: SessionAccess,
  shown: ReplicationNames | undefined,
): ReplicationNames {
  if (access.replication.status === 'approved') return access.replication.names
  if (shown) return shown
  const name = `etlo_${crypto.randomUUID().replaceAll('-', '').slice(0, NAME_CHARACTERS)}`
  return { slot: name, publication: name }
}

function masked(readiness: SourceReadiness, ctx: CallContext): SourceReadiness {
  const mask = (text: string) => redact(text, ctx.secrets)
  return {
    lacks: readiness.lacks.map((lack): ReadinessLack =>
      lack.kind === 'owner-runs'
        ? { ...lack, message: mask(lack.message), statement: mask(lack.statement) }
        : { ...lack, message: mask(lack.message) },
    ),
    statements: readiness.statements.map((each) => ({
      ...each,
      does: mask(each.does),
      statement: mask(each.statement),
    })),
  }
}

const notApproved =
  'Logical replication makes a publication and a replication slot in the database, and only the user approves ' +
  "the statements that do: choose logical replication in the source's settings on the Data page, read the " +
  'statements and approve them.'

export async function checkMasked(session: ConnectorSession, ctx: CallContext) {
  try {
    await session.check(ctx)
  } catch (error: unknown) {
    throw maskedError(error, ctx)
  }
}

export async function readinessMasked(session: ConnectorSession, ctx: CallContext, names: ReplicationNames) {
  try {
    return masked(await session.readiness(ctx, { names }), ctx)
  } catch (error: unknown) {
    throw maskedError(error, ctx)
  }
}

export function readyMasked(access: SessionAccess) {
  return async (session: ConnectorSession, ctx: CallContext) => {
    await checkMasked(session, ctx)
    if (access.replication.status !== 'approved') throw new Error(notApproved)
    const readiness = await readinessMasked(session, ctx, access.replication.names)
    if (readiness.lacks.length > 0) {
      const said = (lack: ReadinessLack) =>
        lack.kind === 'owner-runs' ? `${lack.message}: ${lack.statement}` : lack.message
      throw new Error(readiness.lacks.map(said).join('\n'))
    }
  }
}

export async function testMasked(session: ConnectorSession, ctx: CallContext) {
  try {
    return maskedTest(await session.test(ctx), (text) => redact(text, ctx.secrets))
  } catch (error: unknown) {
    throw maskedError(error, ctx)
  }
}

export async function accountMasked(session: ConnectorSession, ctx: CallContext) {
  try {
    return await session.account(ctx)
  } catch (error: unknown) {
    throw maskedError(error, ctx)
  }
}

function maskedError(error: unknown, ctx: CallContext) {
  const maskedCopy = new Error(redact(errorMessage(error), ctx.secrets))
  if (error instanceof Error) maskedCopy.name = error.name
  return maskedCopy
}

export async function outcomeOf<Loaded extends object>(
  ctx: CallContext,
  read: () => Promise<Loaded>,
): Promise<DraftReadOutcome<Loaded>> {
  try {
    const loaded = await read()
    return { status: 'loaded', ...loaded }
  } catch (error: unknown) {
    const message = redact(errorMessage(error), ctx.secrets)
    const refused = error instanceof HttpError && (error.status === 401 || error.status === 403)
    if (refused) return { status: 'refused', httpStatus: error.status, message }
    return { status: 'failed', message }
  }
}
