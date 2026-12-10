import type { FileSink, Subprocess } from 'bun'
import { errorMessage } from '@etlo/connector-sdk'
import manifest from '../../../../package.json' with { type: 'json' }
import type { CliProcesses } from '../processes.ts'

// Codex: its app-server takes and sends messages with no `jsonrpc` field.
export interface JsonRpcMessage {
  id?: number | string
  method?: string
  params?: unknown
  result?: unknown
  error?: { code?: number; message?: string }
}

export interface CodexLaunch {
  executable: string
  args: string[]
  env: Record<string, string>
  cwd: string
  stderr: (line: string) => void
}

export interface CodexPeer {
  messages: AsyncIterable<JsonRpcMessage>
  send(message: JsonRpcMessage): void
  close(): Promise<void>
}

export type CodexSpawn = (launch: CodexLaunch) => CodexPeer

export interface CodexConnectionOptions {
  peer: CodexPeer
  onRequest: (method: string, params: unknown) => unknown
  onNotification: (method: string, params: unknown) => void
}

export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    readonly said: string,
  ) {
    super(`Codex answered ${method} with an error: ${said}`)
    this.name = 'CodexRpcError'
  }
}

interface PendingRequest {
  method: string
  response: ReturnType<typeof Promise.withResolvers<unknown>>
}

const EXIT_GRACE_MS = 2000

const METHOD_NOT_FOUND = -32601

export class CodexConnection {
  readonly closed: Promise<void>
  private readonly peer: CodexPeer
  private readonly onRequest: CodexConnectionOptions['onRequest']
  private readonly onNotification: CodexConnectionOptions['onNotification']
  private readonly pending = new Map<number | string, PendingRequest>()
  private nextId = 1

  constructor(options: CodexConnectionOptions) {
    this.peer = options.peer
    this.onRequest = options.onRequest
    this.onNotification = options.onNotification
    this.closed = this.read()
  }

  request<T>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++
    const response = Promise.withResolvers<unknown>()
    this.pending.set(id, { method, response })
    try {
      this.peer.send({ id, method, params })
    } catch (error: unknown) {
      this.pending.delete(id)
      throw error
    }
    return response.promise as Promise<T>
  }

  async initialize() {
    const clientInfo = { name: 'etlo', title: 'Etlo', version: manifest.version }
    const capabilities = { experimentalApi: false, requestAttestation: false }
    await this.request('initialize', { clientInfo, capabilities })
    this.notify('initialized')
  }

  notify(method: string, params?: unknown) {
    this.peer.send(params === undefined ? { method } : { method, params })
  }

  async close() {
    await this.peer.close()
    await this.closed
  }

  private async read() {
    let ending = 'Codex exited'
    try {
      for await (const message of this.peer.messages) this.dispatch(message)
    } catch (error: unknown) {
      ending = `Codex's output couldn't be read (${errorMessage(error)})`
    }
    for (const { method, response } of this.pending.values()) {
      response.reject(new Error(`${ending} before it answered ${method}`))
    }
    this.pending.clear()
  }

  private dispatch(message: JsonRpcMessage) {
    const { id, method } = message
    if (method !== undefined && id !== undefined) this.answer(id, method, message.params)
    else if (method !== undefined) this.onNotification(method, message.params)
    else if (id !== undefined) this.settle(id, message)
  }

  private answer(id: number | string, method: string, params: unknown) {
    try {
      const result = this.onRequest(method, params)
      this.peer.send({ id, result })
    } catch (error: unknown) {
      this.peer.send({ id, error: { code: METHOD_NOT_FOUND, message: errorMessage(error) } })
    }
  }

  private settle(id: number | string, message: JsonRpcMessage) {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    const { method, response } = pending
    if (!message.error) {
      response.resolve(message.result)
      return
    }
    const said = message.error.message ?? 'no reason given'
    response.reject(new CodexRpcError(method, message.error.code, said))
  }
}

export function spawnAppServer(launch: CodexLaunch, processes: CliProcesses): CodexPeer {
  const argv = [launch.executable, ...launch.args]
  const child = processes.spawn(argv, {
    cwd: launch.cwd,
    env: launch.env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  void forEachLine(child.stderr, launch.stderr)
  let open = true
  return {
    messages: jsonLines(child.stdout),
    send: (message) => {
      if (!open) return
      void child.stdin.write(`${JSON.stringify(message)}\n`)
      void child.stdin.flush()
    },
    close: async () => {
      if (open) {
        open = false
        await endInput(child.stdin)
      }
      await stop(child)
    },
  }
}

async function endInput(stdin: FileSink) {
  try {
    await stdin.end()
  } catch {}
}

async function stop(child: Subprocess) {
  const exited = await exitsWithin(child.exited, EXIT_GRACE_MS)
  if (exited) return
  child.kill('SIGTERM')
  const terminated = await exitsWithin(child.exited, EXIT_GRACE_MS)
  if (terminated) return
  child.kill('SIGKILL')
  await child.exited
}

async function exitsWithin(exited: Promise<number>, ms: number) {
  const timeout = Bun.sleep(ms).then(() => false)
  return Promise.race([exited.then(() => true), timeout])
}

async function* jsonLines(stream: ReadableStream<Uint8Array>) {
  for await (const line of lines(stream)) yield JSON.parse(line) as JsonRpcMessage
}

async function forEachLine(stream: ReadableStream<Uint8Array>, each: (line: string) => void) {
  for await (const line of lines(stream)) each(line)
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true })
    let end = buffer.indexOf('\n')
    while (end >= 0) {
      const line = buffer.slice(0, end).trim()
      buffer = buffer.slice(end + 1)
      if (line) yield line
      end = buffer.indexOf('\n')
    }
  }
  const rest = buffer.trim()
  if (rest) yield rest
}
