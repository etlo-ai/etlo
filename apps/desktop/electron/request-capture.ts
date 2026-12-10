import type { CapturedRequest, RequestKind } from '@etlo/engine'
import type { WebContents } from 'electron'

const PROTOCOL_VERSION = '1.3'

const KINDS: Record<string, RequestKind> = {
  Document: 'document',
  XHR: 'fetch',
  Fetch: 'fetch',
  Script: 'script',
  Stylesheet: 'stylesheet',
  Image: 'image',
  Font: 'font',
  Media: 'media',
}

interface NetworkEvent {
  requestId: string
  loaderId?: string
  type?: string
  request?: { url: string; method: string; headers: Record<string, string> }
  redirectResponse?: { status: number; mimeType?: string }
  response?: { status: number; mimeType?: string }
  encodedDataLength?: number
}

interface Entry {
  captured: CapturedRequest
  devtoolsId: string
}

export class RequestCapture {
  private entries: Entry[] = []
  private readonly refusals = new Map<string, string>()

  private constructor(private readonly contents: WebContents) {}

  static async attach(contents: WebContents) {
    const capture = new RequestCapture(contents)
    contents.debugger.attach(PROTOCOL_VERSION)
    contents.debugger.on('message', (_event, method, params) =>
      capture.receive(method, params as NetworkEvent),
    )
    // Electron: a view that has loaded nothing has no page to take a debugger command, so Network.enable would
    // wait for the first navigation; about:blank makes the page without a request.
    await contents.loadURL('about:blank')
    await contents.debugger.sendCommand('Network.enable')
    return capture
  }

  clear() {
    this.entries = []
    this.refusals.clear()
  }

  refused(url: string, reason: string) {
    this.refusals.set(url, reason)
  }

  requests() {
    return this.entries.map((entry) => entry.captured)
  }

  async body(id: string) {
    const entry = this.entries.find((candidate) => candidate.captured.id === id)
    const answered = entry && entry === this.last(entry.devtoolsId) && entry.captured.status !== null
    if (!entry || !answered || entry.captured.refused) {
      throw new Error(
        `Request ${id} has no response to read: it was refused, never answered, or made by an earlier page. ` +
          'List the requests of the page loaded now.',
      )
    }
    const read = (await this.contents.debugger.sendCommand('Network.getResponseBody', {
      requestId: entry.devtoolsId,
    })) as { body: string; base64Encoded: boolean }
    return read.base64Encoded ? Buffer.from(read.body, 'base64').toString('utf8') : read.body
  }

  detach() {
    if (this.contents.isDestroyed() || !this.contents.debugger.isAttached()) return
    this.contents.debugger.detach()
  }

  private receive(method: string, event: NetworkEvent) {
    switch (method) {
      case 'Network.requestWillBeSent':
        return this.sent(event)
      case 'Network.responseReceived':
        return this.answered(event)
      case 'Network.loadingFailed':
        return this.failed(event)
      case 'Network.loadingFinished':
        return this.finished(event)
    }
  }

  private finished(event: NetworkEvent) {
    const entry = this.last(event.requestId)
    if (entry) entry.captured.size = event.encodedDataLength ?? null
  }

  private sent(event: NetworkEvent) {
    if (!event.request) return
    const previous = this.last(event.requestId)
    if (previous && event.redirectResponse) {
      previous.captured.status = event.redirectResponse.status
      previous.captured.contentType = event.redirectResponse.mimeType ?? null
      previous.captured.id = `${previous.captured.id}.${this.entries.length}`
    }
    const navigation = event.type === 'Document' && event.requestId === event.loaderId
    if (navigation && !event.redirectResponse) this.entries = []
    this.entries.push({
      devtoolsId: event.requestId,
      captured: {
        id: event.requestId,
        url: event.request.url,
        method: event.request.method.toUpperCase(),
        kind: event.type === undefined ? 'other' : (KINDS[event.type] ?? 'other'),
        status: null,
        contentType: null,
        size: null,
        headers: event.request.headers,
      },
    })
  }

  private answered(event: NetworkEvent) {
    const entry = this.last(event.requestId)
    if (!entry || !event.response) return
    entry.captured.status = event.response.status
    entry.captured.contentType = event.response.mimeType ?? null
  }

  private failed(event: NetworkEvent) {
    const entry = this.last(event.requestId)
    const reason = entry && this.refusals.get(entry.captured.url)
    if (reason) entry.captured.refused = reason
  }

  private last(id: string) {
    return this.entries.findLast((entry) => entry.devtoolsId === id)
  }
}
