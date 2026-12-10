import type { ConnectorContext, RequestLimits, ResponseRule } from './contract.ts'
import { formatDuration } from './duration.ts'
import { errorMessage, redact } from './redact.ts'

function displayUrl(url: string) {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return url.replace(/[?#].*$/, '')
  }
}

export function withDisplayUrls(text: string) {
  return text.replace(/https?:(?:\\?\/){2}[^\s"'<>]+/gi, displayUrl)
}

const UNAVAILABLE_STATUSES = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526])

const API_DOWN = 'The API looks down; try again later.'

const CLOUDFLARE_STATUSES: Record<number, string> = {
  520: 'Cloudflare: the origin server returned an unexpected response',
  521: 'Cloudflare: the origin server is down',
  522: 'Cloudflare: the origin server timed out',
  523: 'Cloudflare: the origin server is unreachable',
  524: 'Cloudflare: the origin server took too long to respond',
  525: 'Cloudflare: the SSL handshake with the origin server failed',
  526: "Cloudflare: the origin server's SSL certificate is invalid",
}

function describeStatus(status: number, url: string) {
  const meaning = CLOUDFLARE_STATUSES[status]
  const explained = meaning ? ` (${meaning})` : ''
  return `HTTP ${status} from ${displayUrl(url)}${explained}`
}

function bodyExcerpt(body: string) {
  const text = withDisplayUrls(body.trim())
  if (/^<(!doctype|html)/i.test(text)) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1]
    return title === undefined ? 'an HTML error page' : title.trim()
  }
  return problemTitle(text) ?? text.slice(0, 300)
}

const INTEGER_LITERAL = /^-?\d+$/

const SHORTEST_UNSAFE_INTEGER_DIGITS = String(Number.MAX_SAFE_INTEGER + 1).length
const MAY_HOLD_UNSAFE_INTEGER = new RegExp(
  `(?:^|[\\s,:\\[])-?\\d{${SHORTEST_UNSAFE_INTEGER_DIGITS},}(?=$|[\\s,\\]}])`,
)

export function parseResponseJson(body: string): unknown {
  if (!MAY_HOLD_UNSAFE_INTEGER.test(body)) return JSON.parse(body)
  return JSON.parse(body, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number' || Number.isSafeInteger(value)) return value
    const source = context?.source
    return source !== undefined && INTEGER_LITERAL.test(source) ? source : value
  })
}

function problemTitle(text: string) {
  if (!text.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const { type, title } = parsed as { type?: unknown; title?: unknown }
  if (typeof type !== 'string' || typeof title !== 'string') return undefined
  return withDisplayUrls(title)
}

function httpErrorMessage(status: number, body: string, url: string, attempts: number) {
  const tries = attempts > 1 ? ` after ${attempts} attempts` : ''
  const head = `${describeStatus(status, url)}${tries}`
  const excerpt = bodyExcerpt(body)
  if (UNAVAILABLE_STATUSES.has(status)) {
    return excerpt ? `${head}. ${API_DOWN} Response: ${excerpt}` : `${head}. ${API_DOWN}`
  }
  return excerpt ? `${head}: ${excerpt}` : head
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    url: string,
    {
      attempts = 1,
      message,
    }: {
      attempts?: number
      message?: string
    } = {},
  ) {
    super(message ?? httpErrorMessage(status, body, url, attempts))
  }

  get unavailable() {
    return UNAVAILABLE_STATUSES.has(this.status)
  }
}

const skipAction = (action: ResponseRule['action']) => action === 'skip' || action === 'skipStream'

export class ResponseSkipped extends Error {
  override name = 'ResponseSkipped'
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

export class StreamSkipped extends ResponseSkipped {
  override name = 'StreamSkipped'
}

function matchRule(rules: ResponseRule[], status: number, headers: Headers, body: string) {
  const ok = status >= 200 && status < 300
  return rules.find((rule) => {
    if (rule.status ? !rule.status.includes(status) : ok) return false
    if (rule.header) {
      const value = headers.get(rule.header.name)
      if (value === null) return false
      if (rule.header.equals !== undefined && value.trim() !== rule.header.equals.trim()) return false
    }
    if (rule.body !== undefined && !bodyPattern(rule, rule.body)?.test(body)) return false
    return true
  })
}

const bodyPatterns = new WeakMap<ResponseRule, RegExp | null>()

function bodyPattern(rule: ResponseRule, source: string) {
  let pattern = bodyPatterns.get(rule)
  if (pattern === undefined) {
    pattern = compilePattern(source)
    bodyPatterns.set(rule, pattern)
  }
  return pattern
}

function compilePattern(source: string) {
  try {
    return new RegExp(source, 'i')
  } catch {
    return null
  }
}

function defaultAction(status: number) {
  if (status >= 200 && status < 300) return 'success'
  if (status === 429 || status >= 500) return 'retry'
  return 'fail'
}

function declaredWait(headers: Headers, resetHeader: string | undefined) {
  const retryAfter = headers.get('retry-after')
  if (retryAfter !== null) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) return { ms: seconds * 1000, header: 'Retry-After' }
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date) && date > Date.now()) return { ms: date - Date.now(), header: 'Retry-After' }
  }
  if (resetHeader) {
    const reset = Number(headers.get(resetHeader))
    const untilReset = reset * 1000 - Date.now() + 1000
    if (Number.isFinite(untilReset) && untilReset > 0) return { ms: untilReset, header: resetHeader }
  }
  return undefined
}

interface JsonResponse<T> {
  status: number
  headers: Headers
  json: T
}

export const REQUEST_TIMEOUT_MS = 5 * 60_000

export const MAX_RETRY_AFTER_MS = 15 * 60_000

export const BACKOFF_MS = 500

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function waitFor(ctx: ConnectorContext, ms: number, reason = 'a declared wait') {
  if (ms <= 0) return
  ctx.waitingUntil?.(Date.now() + ms)
  ctx.trace?.({ type: 'wait', reason, ms })
  await sleep(ms, ctx.signal)
}

async function sleepBeforeRetry(ctx: ConnectorContext, ms: number) {
  ctx.trace?.({ type: 'wait', reason: 'backoff', ms })
  await sleep(ms, ctx.signal)
}

class RequestTimeout extends Error {
  override name = 'TimeoutError'
}

const CONNECTION_ERRORS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPROTO',
  'ETIMEDOUT',
  'EPIPE',
  'ConnectionClosed',
  'ConnectionRefused',
  'FailedToOpenSocket',
])

export function connectionFailed(error: unknown) {
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && CONNECTION_ERRORS.has(code)
}

interface RetryableFailure {
  reason: string
  giveUp(attempts: number): Error
}

function retryableFailure(error: unknown, timeout: AbortSignal, url: string): RetryableFailure | undefined {
  const tries = (attempts: number) => (attempts > 1 ? ` on all ${attempts} attempts` : '')
  if (timeout.aborted) {
    const timedOut = timeout.reason as RequestTimeout
    return {
      reason: timedOut.message,
      giveUp: (attempts) =>
        new RequestTimeout(
          `${timedOut.message}${tries(attempts)}. The API isn't responding; try again later.`,
        ),
    }
  }
  if (!connectionFailed(error)) return undefined
  const shown = displayUrl(url)
  const message = withDisplayUrls(errorMessage(error))
  return {
    reason: `Request to ${shown} failed: ${message}`,
    giveUp: (attempts) =>
      new Error(`Request to ${shown} failed${tries(attempts)}: ${message}`, { cause: error }),
  }
}

function withoutQueryStrings(error: unknown) {
  if (!(error instanceof Error)) return error
  const shown = withDisplayUrls(error.message)
  if (shown !== error.message) Object.defineProperty(error, 'message', { value: shown, configurable: true })
  return error
}

export interface RequestOptions {
  retries?: number
  timeoutMs?: number
  rules?: ResponseRule[]
}

export function request<T = unknown>(
  ctx: ConnectorContext,
  url: string,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<JsonResponse<T>> {
  return exchange(ctx, url, init, options, {
    read: (response, body) => ({
      status: response.status,
      headers: response.headers,
      json: parseResponseJson(body) as T,
    }),
    streamed: () => undefined,
  })
}

type Bytes = Uint8Array<ArrayBuffer>

export interface StreamedResponse {
  status: number
  headers: Headers
  body: ReadableStream<Bytes>
}

export function requestBody(
  ctx: ConnectorContext,
  url: string,
  init: RequestInit = {},
  options: RequestOptions = {},
): Promise<StreamedResponse> {
  const rulesWithoutBody = (options.rules ?? []).filter((rule) => rule.body === undefined)
  const answer = (response: Response, body: ReadableStream<Bytes>) => ({
    status: response.status,
    headers: response.headers,
    body,
  })
  return exchange(ctx, url, init, options, {
    read: (response, body) => answer(response, new Blob([body]).stream()),
    streamed(response) {
      if (matchRule(rulesWithoutBody, response.status, response.headers, '')) return undefined
      return answer(response, response.body ? bodyWithoutQueryStrings(response.body) : new Blob([]).stream())
    },
  })
}

function bodyWithoutQueryStrings(body: ReadableStream<Bytes>): ReadableStream<Bytes> {
  const reader = body.getReader()
  return new ReadableStream<Bytes>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) controller.close()
        else controller.enqueue(chunk.value)
      } catch (error) {
        controller.error(withoutQueryStrings(error))
      }
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

interface ResponseReader<T> {
  read(response: Response, body: string): T
  streamed(response: Response): T | undefined
}

interface RequestPolicy {
  retries: number
  timeoutMs: number
  maxRetryAfterMs: number
  run: string
  backoffMs: number
}

function resolvePolicy(limits: RequestLimits | undefined, options: RequestOptions): RequestPolicy {
  const retries = options.retries ?? 5
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
  if (!limits) {
    return { retries, timeoutMs, maxRetryAfterMs: MAX_RETRY_AFTER_MS, run: 'a sync', backoffMs: BACKOFF_MS }
  }
  return {
    retries: Math.min(retries, limits.retries),
    timeoutMs: Math.min(timeoutMs, limits.timeoutMs),
    maxRetryAfterMs: limits.maxRetryAfterMs,
    run: limits.run,
    backoffMs: limits.backoffMs ?? BACKOFF_MS,
  }
}

type AttemptOutcome<T> =
  | { kind: 'streamed'; value: T }
  | { kind: 'body'; response: Response; body: string }
  | { kind: 'retry'; failure: RetryableFailure }

async function sendAttempt<T>(
  ctx: ConnectorContext,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  reader: ResponseReader<T>,
): Promise<AttemptOutcome<T>> {
  const timeout = new AbortController()
  const timer = setTimeout(
    () =>
      timeout.abort(
        new RequestTimeout(`Request to ${displayUrl(url)} timed out after ${formatDuration(timeoutMs)}`),
      ),
    timeoutMs,
  )
  const startedAt = performance.now()
  try {
    const response = await ctx.fetch(url, { ...init, signal: AbortSignal.any([ctx.signal, timeout.signal]) })
    const method = (init.method ?? 'GET').toUpperCase()
    ctx.debug(
      `${method} ${displayUrl(url)} ${response.status} in ${Math.round(performance.now() - startedAt)} ms`,
    )
    const streamed = response.ok ? reader.streamed(response) : undefined
    if (streamed !== undefined) return { kind: 'streamed', value: streamed }
    return { kind: 'body', response, body: await response.text() }
  } catch (error) {
    if (ctx.signal.aborted) throw ctx.signal.reason
    const failure = retryableFailure(error, timeout.signal, url)
    if (!failure) throw withoutQueryStrings(error)
    return { kind: 'retry', failure }
  } finally {
    clearTimeout(timer)
  }
}

async function pauseAfterFailure(
  ctx: ConnectorContext,
  failure: RetryableFailure,
  attempt: number,
  policy: RequestPolicy,
) {
  if (attempt >= policy.retries) throw failure.giveUp(attempt + 1)
  const delayMs = backoff(attempt, policy.backoffMs)
  ctx.log(`${failure.reason}; ${retryNote(attempt, policy.retries, delayMs)}`)
  ctx.trace?.({ type: 'retry', attempt: attempt + 1, reason: failure.reason })
  await sleepBeforeRetry(ctx, delayMs)
}

function matchedRule(
  ctx: ConnectorContext,
  rules: ResponseRule[] | undefined,
  response: Response,
  body: string,
) {
  if (!rules) return undefined
  const rule = matchRule(rules, response.status, response.headers, body)
  if (rule) ctx.ruleMatched?.(rule, response.status)
  return rule
}

function failResponse(
  response: Response,
  shown: string,
  url: string,
  status: string,
  action: 'skip' | 'skipStream' | 'fail' | 'retry',
  ruleMessage: string | undefined,
  attempt: number,
  retries: number,
) {
  if (skipAction(action)) {
    const Skipped = action === 'skip' ? ResponseSkipped : StreamSkipped
    throw new Skipped(response.status, `${status}: ${ruleMessage ?? bodyExcerpt(shown)}`)
  }
  if (action === 'fail' || attempt >= retries) {
    throw new HttpError(response.status, shown, url, {
      attempts: attempt + 1,
      message: ruleMessage && ruleFailure(status, attempt + 1, ruleMessage, shown),
    })
  }
}

async function pauseForResponseRetry(
  ctx: ConnectorContext,
  response: Response,
  shown: string,
  url: string,
  status: string,
  rule: ResponseRule | undefined,
  attempt: number,
  policy: RequestPolicy,
) {
  const meaning = rule?.message ? ` (${rule.message})` : ''
  const declared = declaredWait(response.headers, rule?.resetHeader)
  ctx.trace?.({ type: 'retry', attempt: attempt + 1, reason: `${status}${meaning}` })
  if (!declared) {
    const delayMs = backoff(attempt, policy.backoffMs)
    ctx.log(`${status}${meaning}; ${retryNote(attempt, policy.retries, delayMs)}`)
    await sleepBeforeRetry(ctx, delayMs)
    return
  }
  if (declared.ms > policy.maxRetryAfterMs) {
    const next = UNAVAILABLE_STATUSES.has(response.status) ? API_DOWN : 'Try again later.'
    const message =
      `${status}${meaning}: the server asked to wait ${formatDuration(declared.ms)} before retrying, ` +
      `longer than the ${formatDuration(policy.maxRetryAfterMs)} ${policy.run} waits. ${next}`
    throw new HttpError(response.status, shown, url, { attempts: attempt + 1, message })
  }
  ctx.log(`${status}${meaning} (${declared.header}); ${retryNote(attempt, policy.retries, declared.ms)}`)
  await waitFor(ctx, declared.ms, declared.header)
}

async function exchange<T>(
  ctx: ConnectorContext,
  url: string,
  init: RequestInit,
  options: RequestOptions,
  reader: ResponseReader<T>,
): Promise<T> {
  const policy = resolvePolicy(ctx.requestLimits, options)
  for (let attempt = 0; ; attempt++) {
    const outcome = await sendAttempt(ctx, url, init, policy.timeoutMs, reader)
    if (outcome.kind === 'streamed') return outcome.value
    if (outcome.kind === 'retry') {
      await pauseAfterFailure(ctx, outcome.failure, attempt, policy)
      continue
    }
    const { response, body } = outcome
    const rule = matchedRule(ctx, options.rules, response, body)
    const action = rule?.action ?? defaultAction(response.status)
    if (action === 'success') return reader.read(response, body)
    const status = describeStatus(response.status, url)
    const shown = redact(body, ctx.secrets)
    failResponse(response, shown, url, status, action, rule?.message, attempt, policy.retries)
    await pauseForResponseRetry(ctx, response, shown, url, status, rule, attempt, policy)
  }
}

function ruleFailure(status: string, attempts: number, message: string, body: string) {
  const tries = attempts > 1 ? ` after ${attempts} attempts` : ''
  const excerpt = bodyExcerpt(body)
  return excerpt ? `${status}${tries}: ${message} The API said: ${excerpt}` : `${status}${tries}: ${message}`
}

const backoff = (attempt: number, backoffMs: number) => Math.min(30_000, backoffMs * 2 ** attempt)

const retryNote = (attempt: number, retries: number, delayMs: number) =>
  `retrying in ${formatDuration(delayMs)} (retry ${attempt + 1} of ${retries})`
