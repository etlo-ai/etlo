import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { DashboardStreamFrame, DashboardStreamOptions } from '../engine-dashboard-stream.ts'
import type { Engine } from '../engine.ts'
import { filtersParam } from './api-params.ts'

const MAX_KNOWN_CHARS = 32_768
const MAX_KNOWN_ENTRIES = 200
const MAX_PRIORITY_CHARS = 8_192
const MAX_PRIORITY_IDS = 200

const knownEntryMapSchema = z
  .record(z.string().min(1).max(256), z.string().min(1).max(256))
  .refine((record) => Object.keys(record).length <= MAX_KNOWN_ENTRIES, {
    message: `at most ${MAX_KNOWN_ENTRIES} known widget entries`,
  })

const knownParam = z
  .string()
  .max(MAX_KNOWN_CHARS)
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown
    } catch {
      ctx.addIssue({ code: 'custom', message: 'must be JSON, e.g. {"revenue":"abc123"}' })
      return z.NEVER
    }
  })
  .pipe(knownEntryMapSchema)
  .optional()

const priorityParam = z
  .string()
  .max(MAX_PRIORITY_CHARS)
  .transform((raw) =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
      .slice(0, MAX_PRIORITY_IDS),
  )
  .optional()

const dashboardStreamQuerySchema = z.object({
  filters: filtersParam,
  priority: priorityParam,
  known: knownParam,
})

export function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`)
    .join('; ')
}

function parseStreamOptions(url: URL): DashboardStreamOptions {
  const parsed = dashboardStreamQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (parsed.success) return parsed.data
  throw new Error(`Invalid query parameters: ${describeIssues(parsed.error)}`)
}

export function dashboardStreamId(method: string, pathname: string): string | null {
  if (method !== 'GET') return null
  const parts = pathname.split('/').filter(Boolean)
  const [first, second, id, fourth] = parts
  if (parts.length !== 4 || first !== 'api' || second !== 'dashboards' || !id || fourth !== 'stream') {
    return null
  }
  return decodeURIComponent(id)
}

export interface DashboardStreamRequest {
  engine: Engine
  principal: Principal
  dashboardId: string
  url: URL
  request: Request
  server: Pick<Bun.Server<unknown>, 'timeout'>
  headers: Record<string, string>
}

export async function handleDashboardStream({
  engine,
  principal,
  dashboardId,
  url,
  request,
  server,
  headers,
}: DashboardStreamRequest): Promise<Response> {
  const options = parseStreamOptions(url)
  const opened = await engine.streamDashboard(principal, dashboardId, options)
  if (opened.prebuiltNdjson !== undefined) {
    return new Response(opened.prebuiltNdjson, {
      headers: { ...headers, 'content-type': 'application/x-ndjson; charset=utf-8' },
    })
  }
  server.timeout(request, 0)

  const streamAbort = new AbortController()
  const onRequestAbort = () => streamAbort.abort()
  if (request.signal.aborted) streamAbort.abort()
  else request.signal.addEventListener('abort', onRequestAbort, { once: true })

  const stream = new ReadableStream<string>({
    start(controller) {
      const enqueue = (frame: DashboardStreamFrame) => {
        if (streamAbort.signal.aborted) return
        try {
          controller.enqueue(`${JSON.stringify(frame)}\n`)
        } catch {
          streamAbort.abort()
        }
      }
      enqueue(opened.meta)
      void opened
        .streamWidgets(enqueue, streamAbort.signal)
        .catch(() => {
          enqueue({
            type: 'error',
            error: "Couldn't finish streaming dashboard widgets. Reload the dashboard to try again.",
          })
        })
        .finally(() => {
          request.signal.removeEventListener('abort', onRequestAbort)
          try {
            controller.close()
          } catch {}
        })
    },
    cancel() {
      streamAbort.abort()
      request.signal.removeEventListener('abort', onRequestAbort)
    },
  })

  return new Response(stream, {
    headers: { ...headers, 'content-type': 'application/x-ndjson; charset=utf-8' },
  })
}
