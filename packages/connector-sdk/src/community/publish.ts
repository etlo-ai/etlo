import {
  type AcceptedPublication,
  baseUrlOf,
  checkPublication,
  COMMUNITY_PREFIX,
  HANDLES_PREFIX,
  type HeldConnector,
} from './formats.ts'
import { communityClaimProblem, communityUrlPath, isCommunityAuthor } from './id.ts'
import type { SpecProblem } from '../declarative/interpreter.ts'
import { errorMessage, redact } from '../connector.ts'

export interface CommunityWriter {
  url: string
  token: string
}

export interface PublishOptions {
  fetch?: (input: string, init: RequestInit) => Promise<Response>
}

const PUBLISH_TIMEOUT_MS = 60_000

export async function publishToCommunity(
  writer: CommunityWriter,
  id: string,
  publication: unknown,
  held: HeldConnector | null,
  options: PublishOptions = {},
): Promise<{ accepted: AcceptedPublication } | { problems: SpecProblem[] }> {
  const checked = checkPublication(id, publication, held)
  if ('problems' in checked) return checked
  const acceptance = { id, version: checked.accepted.spec.version }
  const answer = await send(writer, acceptance, publication, options.fetch ?? fetch)
  if ('problems' in answer) return answer
  return checked
}

interface WorkerAcceptance {
  id: string
  version: string
}

async function send(
  writer: CommunityWriter,
  acceptance: WorkerAcceptance,
  publication: unknown,
  fetchWith: NonNullable<PublishOptions['fetch']>,
): Promise<{ sent: true } | { problems: SpecProblem[] }> {
  const url = `${baseUrlOf(writer.url)}/${communityUrlPath(COMMUNITY_PREFIX, acceptance.id)}`
  const masked = (text: string) => redact(text, { token: writer.token })
  const maskedPath = (answered: unknown): SpecProblem['path'] =>
    Array.isArray(answered)
      ? answered
          .filter((part) => typeof part === 'string' || typeof part === 'number')
          .map((part) => (typeof part === 'string' ? masked(part) : part))
      : []
  const safe = (problems: SpecProblem[]) =>
    problems.map((p) => ({
      ...p,
      path: maskedPath(p.path),
      message: masked(p.message),
    }))
  let response: Response
  try {
    response = await fetchWith(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${writer.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(publication),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    })
  } catch (error: unknown) {
    return {
      problems: safe([{ path: [], message: `The Worker at ${url} didn't answer: ${errorMessage(error)}` }]),
    }
  }
  const text = await response.text()
  const maskedBeforeAnyCut = masked(text)
  if (!response.ok) return { problems: safe(problemsInAnswer(text, response.status, maskedBeforeAnyCut)) }
  if (isAcceptance(text, acceptance)) return { sent: true }
  const answeredBy = response.url && response.url !== url ? ` from ${response.url}` : ''
  return {
    problems: safe([
      {
        path: [],
        message:
          `The publish was answered${answeredBy} by something other than the community Worker, so it doesn't count as published: ` +
          `HTTP ${response.status}: ${maskedBeforeAnyCut.slice(0, 200)}. Check that ${writer.url} is the Worker's address and ` +
          'that nothing in front of it redirects the publish.',
      },
    ]),
  }
}

function isAcceptance(text: string, expected: WorkerAcceptance) {
  try {
    const body = JSON.parse(text) as Partial<WorkerAcceptance> | null
    return body?.id === expected.id && body.version === expected.version
  } catch {
    return false
  }
}

export function problemsInAnswer(text: string, status: number, shownWhenNotProblems: string): SpecProblem[] {
  try {
    const body = JSON.parse(text) as { problems?: SpecProblem[] }
    if (Array.isArray(body.problems)) return body.problems
  } catch {}
  return [{ path: [], message: `HTTP ${status}: ${shownWhenNotProblems.slice(0, 200)}` }]
}

export async function claimCommunityHandle(
  workerUrl: string,
  handle: string,
  tokenHash: string,
  options: PublishOptions = {},
): Promise<{ claimed: true; handle: string } | { problems: SpecProblem[] }> {
  const localProblem = communityClaimProblem(handle, tokenHash)
  if (localProblem) return { problems: [localProblem] }
  const url = `${baseUrlOf(workerUrl)}/${HANDLES_PREFIX}`
  const fetchWith = options.fetch ?? fetch
  let response: Response
  try {
    response = await fetchWith(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, tokenHash }),
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    })
  } catch (error: unknown) {
    return {
      problems: [{ path: [], message: `The Worker at ${url} didn't answer: ${errorMessage(error)}` }],
    }
  }
  const text = await response.text()
  if (!response.ok) return { problems: problemsInAnswer(text, response.status, text) }
  if (isClaimAcceptance(text, handle)) return { claimed: true, handle }
  return {
    problems: [
      {
        path: [],
        message: `The handle claim was answered by something other than the community Worker (HTTP ${response.status}).`,
      },
    ],
  }
}

function isClaimAcceptance(text: string, expectedHandle: string) {
  try {
    const body = JSON.parse(text) as { claimed?: unknown; handle?: unknown } | null
    return body?.claimed === true && body.handle === expectedHandle
  } catch {
    return false
  }
}

export async function releaseCommunityHandle(
  writer: CommunityWriter,
  handle: string,
  options: PublishOptions = {},
): Promise<{ released: true } | { status: number; problems: SpecProblem[] }> {
  if (!isCommunityAuthor(handle)) {
    return { status: 400, problems: [{ path: ['author'], message: `Handle "${handle}" is invalid.` }] }
  }
  const url = `${baseUrlOf(writer.url)}/${HANDLES_PREFIX}/${encodeURIComponent(handle)}`
  const masked = (text: string) => redact(text, { token: writer.token })
  const fetchWith = options.fetch ?? fetch
  let response: Response
  try {
    response = await fetchWith(url, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${writer.token}` },
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    })
  } catch (error: unknown) {
    return {
      status: 0,
      problems: [{ path: [], message: masked(`The Worker at ${url} didn't answer: ${errorMessage(error)}`) }],
    }
  }
  const text = await response.text()
  const maskedText = masked(text)
  if (!response.ok) {
    return {
      status: response.status,
      problems: problemsInAnswer(text, response.status, maskedText).map((p) => ({
        ...p,
        message: masked(p.message),
      })),
    }
  }
  return { released: true }
}
