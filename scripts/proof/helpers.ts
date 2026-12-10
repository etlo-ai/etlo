import { cp } from 'node:fs/promises'
import { DEV_TOKEN } from '../dev-isolated'

export interface EngineApi {
  readonly baseUrl: string
  readonly token: string
  get: <Result = unknown>(path: string) => Promise<Result>
  post: <Result = unknown>(path: string, body?: unknown) => Promise<Result>
  delete: <Result = unknown>(path: string) => Promise<Result>
  query: (sql: string) => Promise<{ columns: unknown[]; rows: Record<string, unknown>[] }>
}

export interface MockApiServer {
  url: string
  close: () => void
}

const SENSITIVE_QUERY_KEYS = ['invitation', 'token'] as const

export function sanitizeProofUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    for (const key of SENSITIVE_QUERY_KEYS) {
      if (parsed.searchParams.has(key)) parsed.searchParams.set(key, '[redacted]')
    }
    parsed.pathname = parsed.pathname.replace(/(\/api\/invitations\/)[^/]+/, '$1[redacted]')
    return /^https?:\/\//.test(rawUrl)
      ? parsed.toString()
      : `${parsed.pathname}${parsed.search}${parsed.hash}`
  } catch {
    return rawUrl
  }
}

export async function cloneWorkspace(sourceDir: string, destDir: string): Promise<void> {
  if (process.platform === 'darwin') {
    const proc = Bun.spawn(['cp', '-cR', sourceDir, destDir], { stdout: 'ignore', stderr: 'pipe' })
    if ((await proc.exited) === 0) return
  }
  await cp(sourceDir, destDir, { recursive: true })
}

export function createEngineApi(baseUrl: string, token = DEV_TOKEN): EngineApi {
  const root = baseUrl.replace(/\/$/, '')
  async function request<Result>(method: string, path: string, body?: unknown): Promise<Result> {
    const response = await fetch(`${root}${path.startsWith('/') ? path : `/${path}`}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (!response.ok) {
      throw new Error(`Engine ${method} ${path} failed (${response.status}): ${await response.text()}`)
    }
    const text = await response.text()
    return (text ? JSON.parse(text) : undefined) as Result
  }
  return {
    baseUrl: root,
    token,
    get: (path) => request('GET', path),
    post: (path, body) => request('POST', path, body),
    delete: (path) => request('DELETE', path),
    query: (sql) => request('POST', '/api/query', { sql }),
  }
}

export function startMockApi(handler: (request: Request) => Response | Promise<Response>): MockApiServer {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler })
  return {
    url: `http://127.0.0.1:${server.port}`,
    close: () => {
      void server.stop(true)
    },
  }
}
