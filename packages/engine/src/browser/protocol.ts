import type { HostRule, ExtractedPage, PageVisit, SelectorExtraction } from '@etlo/connector-sdk'
import type { PageText } from '@etlo/connector-sdk/page-inspection'
import type { InPageRequest, InPageResponse } from '../connector-side/page-channel.ts'
import type { GuardRules } from '../connector-side/session-start.ts'

export interface BrowserHost {
  open(session: string, options: HostSessionOptions): Promise<void>
  navigate(session: string, url: string): Promise<PageVisit>
  fetch(session: string, request: InPageRequest): Promise<InPageResponse>
  signIn(session: string, url: string): Promise<PageVisit>
  extract(session: string, extraction: SelectorExtraction): Promise<ExtractedPage>
  readStream(session: string, stream: string | null): Promise<void>
  close(session: string): Promise<void>
  forget(partition: string): Promise<void>

  show(session: string): Promise<void>
  requests(session: string): Promise<CapturedRequest[]>
  responseBody(session: string, request: string): Promise<string>
  click(session: string, selector: string): Promise<PageVisit>
  scroll(session: string): Promise<ScrolledPage>
  read(session: string, selector: string | undefined, limitChars: number): Promise<PageText>
  handOver(from: string, to: string): Promise<void>
}

export type RequestKind =
  | 'document'
  | 'fetch'
  | 'script'
  | 'stylesheet'
  | 'image'
  | 'font'
  | 'media'
  | 'other'

export interface CapturedRequest {
  id: string
  url: string
  method: string
  kind: RequestKind
  status: number | null
  contentType: string | null
  size: number | null
  headers: Record<string, string>
  refused?: string
}

export interface ScrolledPage {
  top: number
  height: number
  atEnd: boolean
}

export interface HostSessionOptions {
  partition: string
  rules: NetworkRules
  sync?: boolean
}

export interface NetworkRules extends GuardRules {
  hosts: HostRule[]
  scriptHosts: string[]
  posts: Record<string, string[]>
}

export type HostCall = {
  [Op in keyof BrowserHost]: { id: number; op: Op; args: Parameters<BrowserHost[Op]> }
}[keyof BrowserHost]

export type HostReply = { id: number; result: unknown } | { id: number; error: string }

export const HOST_PROTOCOL = 'etlo-browser-host'

export const TOKEN_PROTOCOL_PREFIX = 'etlo-token.'

export const HOST_PATH = '/api/browser-host'

export const HOST_CONNECTED = JSON.stringify({ connected: true })
