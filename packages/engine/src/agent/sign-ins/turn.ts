import { mkdir, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { errorMessage } from '@etlo/connector-sdk'
import { createUIMessageStream, type UIMessageChunk, type UIMessageStreamWriter } from 'ai'
import type { Principal } from '../../auth/principal.ts'
import type { SignInId } from '../../shared/types.ts'
import type { AgentContext, AgentUIMessage, ToolScope } from '../agent.ts'
import { draftScopeOf } from '../editor-tools.ts'
import type { AgentRuntime, RuntimeTurn } from '../agent-turn.ts'
import { CliAnswer, type CliTurnOutcome, failureOf } from './answer.ts'
import {
  instructionsHash,
  newSession,
  type SessionOpening,
  sessionOpening,
  shortenedSession,
} from './session.ts'
import type { CliRun, CliSessionOptions, HeldRun, ProviderCli } from './sign-ins.ts'

export interface CliTurnOptions {
  id: SignInId
  cli: ProviderCli
  hold: () => Promise<HeldRun>
  stopping: AbortSignal
  mcpUrl: URL
  workspaceRoot: string
  model?: string
  tools: (principal: Principal, scope: ToolScope) => string[] | Promise<string[]>
  instructions: (context: AgentContext) => string | Promise<string>
  secrets: () => Promise<Record<string, string>>
  signedOut?: () => void
}

interface StoppableTurn extends RuntimeTurn {
  signal: AbortSignal
}

type RunSession = (opening: SessionOpening) => Promise<CliTurnOutcome | 'forgotten'>

type StreamOrFailure = ReturnType<typeof Promise.withResolvers<ReadableStream<UIMessageChunk>>>

export class CliTurn implements AgentRuntime {
  constructor(private readonly options: CliTurnOptions) {}

  async answer(turn: RuntimeTurn) {
    const held = await this.options.hold()
    const opened: StreamOrFailure = Promise.withResolvers()
    void this.answerOn(held, this.stoppable(turn), opened)
    return opened.promise
  }

  private stoppable(turn: RuntimeTurn): StoppableTurn {
    const signals = turn.signal ? [turn.signal, this.options.stopping] : [this.options.stopping]
    return { ...turn, signal: AbortSignal.any(signals) }
  }

  private async answerOn(held: HeldRun, turn: StoppableTurn, opened: StreamOrFailure) {
    try {
      await emptyWorkingFolder(held.run.cwd, this.options.workspaceRoot)
      const secrets = await this.options.secrets()
      await this.streamAnswer(held.run, turn, secrets, opened)
    } catch (error: unknown) {
      opened.reject(error)
    } finally {
      await held.release()
    }
  }

  private streamAnswer(
    run: CliRun,
    turn: StoppableTurn,
    secrets: Record<string, string>,
    opened: StreamOrFailure,
  ) {
    const ended = Promise.withResolvers<void>()
    let answer: CliAnswer | undefined
    let failedMessage: string | undefined
    const stream = createUIMessageStream<AgentUIMessage>({
      originalMessages: turn.messages,
      execute: async ({ writer }) => {
        try {
          writer.write({ type: 'start', messageMetadata: turn.metadata })
          answer = new CliAnswer(writer, turn, secrets)
          const outcome = await this.playSettled(run, turn, answer)
          if (turn.signal.aborted) {
            writer.write({ type: 'abort' })
            return
          }
          this.endWith(outcome, writer)
          writer.write({ type: 'finish' })
        } finally {
          ended.resolve()
        }
      },
      onError: (error) => {
        const said = errorMessage(error)
        const message = answer ? answer.redact(said) : said
        failedMessage = message
        run.log.warn(`turn ${turn.metadata.turnId} failed: ${message}`)
        return message
      },
      onEnd: ({ messages }) => {
        const recorded =
          failedMessage === undefined
            ? messages
            : messages.map((message, index) =>
                index === messages.length - 1 && message.role === 'assistant' && message.parts.length === 0
                  ? { ...message, metadata: { ...message.metadata, error: failedMessage } }
                  : message,
              )
        return turn.end(recorded)
      },
    })
    opened.resolve(stream)
    return ended.promise
  }

  private async playSettled(run: CliRun, turn: StoppableTurn, answer: CliAnswer) {
    try {
      return await this.play(run, turn, answer)
    } finally {
      answer.closeBlocks()
      await answer.settled()
    }
  }

  private async play(run: CliRun, turn: StoppableTurn, answer: CliAnswer): Promise<CliTurnOutcome> {
    const session = await this.sessionOptions(run, turn)
    const runSession: RunSession = (opening) => this.options.cli.runSession(run, opening, answer, session)
    const outcome = await this.runThreadSession(turn, runSession, session.instructions)
    if (outcome.kind !== 'context_full' || turn.signal.aborted) return outcome
    const retried = await this.runNewSession(shortenedSession(turn), runSession)
    if (retried.kind === 'context_full') turn.recordSession(null)
    return retried
  }

  private async runThreadSession(turn: StoppableTurn, run: RunSession, instructions: string) {
    const opening = sessionOpening(this.options.id, turn, instructions)
    if (opening.kind === 'new') return this.runNewSession(opening, run)
    const outcome = await run(opening)
    if (outcome !== 'forgotten') return outcome
    return this.runNewSession(newSession(turn), run)
  }

  private async runNewSession(opening: SessionOpening, run: RunSession) {
    const outcome = await run(opening)
    if (outcome === 'forgotten') {
      throw new Error(`${this.options.cli.cli} lost a session it had only just started`)
    }
    return outcome
  }

  private async sessionOptions(run: CliRun, turn: StoppableTurn): Promise<CliSessionOptions> {
    const { cli, model, mcpUrl } = this.options
    const context: AgentContext = {
      principal: turn.principal,
      timezone: turn.timezone,
      dashboardId: turn.dashboardId,
      editor: turn.editor,
      themes: turn.themes,
      projectContext: turn.projectContext,
    }
    const instructions = await this.options.instructions(context)
    const recorded = { signIn: this.options.id, instructionsHash: instructionsHash(instructions) }
    const tools = await this.options.tools(turn.principal, {
      draft: draftScopeOf(context, turn.metadata.turnId),
      keepsThemes: turn.themes !== undefined,
    })
    return {
      mcpUrl,
      model,
      names: cli,
      tools,
      instructions,
      startTimeoutMs: run.timeoutMs,
      log: run.log,
      signal: turn.signal,
      opened: (sessionId) => turn.recordSession({ ...recorded, id: sessionId }),
    }
  }

  private endWith(outcome: CliTurnOutcome, writer: UIMessageStreamWriter<AgentUIMessage>) {
    const failed = failureOf(outcome, this.options.cli)
    if (!failed) return
    if (outcome.kind === 'signed_out') this.options.signedOut?.()
    if (failed.failure) {
      writer.write({ type: 'message-metadata', messageMetadata: { failure: failed.failure } })
    }
    throw new Error(failed.message)
  }
}

async function emptyWorkingFolder(folder: string, workspaceRoot: string) {
  const overlaps = [relative(workspaceRoot, folder), relative(folder, workspaceRoot)]
  if (overlaps.some((path) => !path.startsWith('..'))) {
    throw new Error(
      `The CLI's working folder ${folder} overlaps the workspace; it must be a folder of its own`,
    )
  }
  await mkdir(folder, { recursive: true })
  const left = await readdir(folder)
  await Promise.all(left.map((name) => rm(join(folder, name), { recursive: true, force: true })))
}
