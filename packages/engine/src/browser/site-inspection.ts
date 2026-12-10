import { maskBody, maskDeep, maskJwts, MIN_MASKED_VALUE, redact, type PageVisit } from '@etlo/connector-sdk'
import type { PageText } from '@etlo/connector-sdk/page-inspection'
import type { CapturedRequest, ScrolledPage } from './protocol.ts'
import type { HostPage } from './browser-hosts.ts'

type SiteStep =
  | { op: 'open'; url: string }
  | { op: 'wait_for_sign_in' }
  | { op: 'navigate'; url: string }
  | { op: 'click'; selector: string }
  | { op: 'scroll' }
  | { op: 'requests' }
  | { op: 'response'; request: string }
  | { op: 'read'; selector?: string }

export type InspectionStep = Exclude<SiteStep, { op: 'open' }>

interface VisitedPage {
  page: string | null
  url: string
  status: number
}

type ListedRequest = Omit<CapturedRequest, 'headers'>

interface StepResults {
  open: VisitedPage & { hosts: string[] }
  wait_for_sign_in: VisitedPage & { note: string }
  navigate: VisitedPage
  click: VisitedPage
  scroll: ScrolledPage & { page: string | null }
  requests: {
    page: string | null
    total: number
    requests: ListedRequest[]
    notListed: number
  }
  response: {
    page: string | null
    request: string
    method: string
    url: string
    status: number | null
    contentType: string | null
    body: string
    truncated: boolean
  }
  read: PageText & { page: string | null; selector: string | null }
}

export type StepResult<S extends SiteStep> = StepResults[S['op']]

export interface InspectionStart {
  partition: string
  page: HostPage
  hosts: string[]
  secrets: Record<string, string>
}

const IDLE_MS = 15 * 60_000

const INSPECTED_TEXT_LIMIT = 20_000

const LISTED_KINDS = new Set(['document', 'fetch'])

const SIGNED_IN_NOTE =
  'The user clicked Done. If page is still a sign-in page, they did not sign in: ask them, and wait again.'

const STRIPPED_HEADERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization'])

const CREDENTIAL_NAME = /token|csrf|xsrf|session|sid|auth|key|secret|signature|password|code/i

export interface InspectionOwner {
  user: string
  thread: string
}

export class SiteInspections {
  private readonly byOwner = new Map<string, Inspection>()

  constructor(private readonly budgetChars: number) {}

  async open(owner: InspectionOwner, start: InspectionStart, url: string) {
    const key = keyOf(owner)
    await this.closeKey(key)
    const inspection = new Inspection(start, this.budgetChars, () => void this.closeIf(key, inspection))
    this.byOwner.set(key, inspection)
    return inspection.run({ op: 'open', url })
  }

  async step<S extends InspectionStep>(
    owner: InspectionOwner,
    step: S,
    signal?: AbortSignal,
  ): Promise<StepResult<S>> {
    const inspection = this.byOwner.get(keyOf(owner))
    if (!inspection) {
      throw new Error('No site is open: open it with open_site first, with the connector you are building.')
    }
    return inspection.run(step, signal)
  }

  async closeFor(partition: string) {
    const keys = [...this.byOwner].filter(([, inspection]) => inspection.partition === partition)
    await Promise.all(keys.map(([key]) => this.closeKey(key)))
  }

  async close() {
    await Promise.all([...this.byOwner.keys()].map((key) => this.closeKey(key)))
  }

  private async closeKey(key: string) {
    const inspection = this.byOwner.get(key)
    this.byOwner.delete(key)
    await inspection?.close()
  }

  private async closeIf(key: string, inspection: Inspection) {
    if (this.byOwner.get(key) === inspection) await this.closeKey(key)
  }
}

const keyOf = (owner: InspectionOwner) => JSON.stringify([owner.user, owner.thread])

class Inspection {
  readonly partition: string
  private readonly page: HostPage
  private readonly hosts: string[]
  private readonly masked: Record<string, string>
  private idle: ReturnType<typeof setTimeout> | null = null
  private visit: PageVisit | null = null

  constructor(
    start: InspectionStart,
    private readonly budgetChars: number,
    private readonly closeSelf: () => void,
  ) {
    this.partition = start.partition
    this.page = start.page
    this.hosts = start.hosts
    this.masked = { ...start.secrets }
  }

  async run<S extends SiteStep>(step: S, signal?: AbortSignal) {
    this.keepOpen()
    const result = await this.result(step, signal)
    // TypeScript: a switch on step.op narrows step but not the type parameter S, so the result is cast
    return fitted(this.mask(result), this.budgetChars) as StepResult<S>
  }

  async close() {
    if (this.idle) clearTimeout(this.idle)
    await this.page.close()
  }

  private keepOpen() {
    if (this.idle) clearTimeout(this.idle)
    this.idle = setTimeout(this.closeSelf, IDLE_MS)
    this.idle.unref?.()
  }

  private async result(step: SiteStep, signal?: AbortSignal) {
    switch (step.op) {
      case 'open': {
        await this.page.show()
        return { ...this.visited(await this.page.navigate(step.url)), hosts: this.hosts }
      }
      case 'wait_for_sign_in':
        return { ...(await this.signIn(signal)), note: SIGNED_IN_NOTE }
      case 'navigate':
        return this.visited(await this.page.navigate(step.url))
      case 'click':
        return this.visited(await this.page.click(step.selector))
      case 'scroll':
        return { page: this.where(), ...(await this.page.scroll()) }
      case 'requests':
        return this.requestList(await this.page.requests())
      case 'response':
        return this.response(step.request)
      case 'read': {
        const read = await this.page.read(step.selector, INSPECTED_TEXT_LIMIT)
        return { page: this.where(), selector: step.selector ?? null, ...read }
      }
    }
  }

  private async signIn(signal?: AbortSignal) {
    const url = this.visit?.url
    if (!url) throw new Error('No page is open to sign in on: open the site with open_site first.')
    const closeEarly = () => this.closeSelf()
    signal?.addEventListener('abort', closeEarly, { once: true })
    try {
      return this.visited(await this.page.signIn(url))
    } finally {
      signal?.removeEventListener('abort', closeEarly)
    }
  }

  private visited(visit: PageVisit) {
    this.visit = visit
    return { page: this.where(), url: visit.url, status: visit.status }
  }

  private where() {
    if (!this.visit) return null
    const url = new URL(this.visit.url)
    return `${url.host}${url.pathname}`
  }

  private requestList(captured: CapturedRequest[]): StepResults['requests'] {
    for (const request of captured) this.learnCredentials(request)
    const listed = captured.filter((request) => LISTED_KINDS.has(request.kind) || request.refused)
    const requests = listed.map(listedOf)
    return {
      page: this.where(),
      total: captured.length,
      requests,
      notListed: captured.length - requests.length,
    }
  }

  private async response(id: string): Promise<StepResults['response']> {
    const captured = await this.page.requests()
    for (const request of captured) this.learnCredentials(request)
    const request = captured.find((candidate) => candidate.id === id)
    if (!request) {
      throw new Error(`No request ${id} on the page open now: list_requests names the ones it made.`)
    }
    const { method, status, contentType } = request
    const body = maskBody(await this.page.responseBody(id), (text) => this.maskText(text))
    return {
      page: this.where(),
      request: id,
      method,
      url: request.url,
      status,
      contentType,
      body: body.slice(0, INSPECTED_TEXT_LIMIT),
      truncated: body.length > INSPECTED_TEXT_LIMIT,
    }
  }

  private learnCredentials(request: CapturedRequest) {
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase()
      if (STRIPPED_HEADERS.has(lower) || CREDENTIAL_NAME.test(lower)) this.remember(lower, value)
    }
    if (!URL.canParse(request.url)) return
    for (const [name, value] of new URL(request.url).searchParams) {
      if (CREDENTIAL_NAME.test(name)) this.remember(name, value)
    }
  }

  private remember(name: string, value: string) {
    const parts = [value, ...value.split(/[;,\s]+/).map((part) => part.slice(part.indexOf('=') + 1))]
    for (const part of parts) {
      if (part.length >= MIN_MASKED_VALUE) this.masked[`${name}:${part}`] = part
    }
  }

  private maskText(text: string) {
    return maskJwts(redact(text, this.masked))
  }

  private mask<T>(result: T): T {
    return maskDeep(result, (text) => this.maskText(text), { credentialKeys: true })
  }
}

function listedOf(request: CapturedRequest): ListedRequest {
  const { id, method, kind, status, contentType, size, refused } = request
  const listed: ListedRequest = {
    id,
    method,
    kind,
    url: withoutQueryValues(request.url),
    status,
    contentType,
    size,
  }
  if (refused !== undefined) listed.refused = refused
  return listed
}

function withoutQueryValues(url: string) {
  if (!URL.canParse(url)) return url
  const parsed = new URL(url)
  const names = [...new Set(parsed.searchParams.keys())]
  const query = names.length > 0 ? `?${names.map((name) => `${encodeURIComponent(name)}=`).join('&')}` : ''
  return `${parsed.origin}${parsed.pathname}${query}`
}

const encodedLength = (value: unknown) => JSON.stringify(value).length

function fitted<T>(result: T, budgetChars: number): T {
  if (encodedLength(result) <= budgetChars) return result
  const value = result as Record<string, unknown>
  if (Array.isArray(value['requests'])) {
    const requests = [...(value['requests'] as ListedRequest[])]
    let notListed = value['notListed'] as number
    while (requests.length > 0 && encodedLength({ ...value, requests, notListed }) > budgetChars) {
      requests.pop()
      notListed++
    }
    return { ...value, requests, notListed } as T
  }
  const field = typeof value['body'] === 'string' ? 'body' : 'text'
  let text = String(value[field])
  for (let over = encodedLength(value) - budgetChars; over > 0;) {
    text = text.slice(0, Math.max(0, text.length - over))
    over = encodedLength({ ...value, [field]: text, truncated: true }) - budgetChars
  }
  return { ...value, [field]: text, truncated: true } as T
}
