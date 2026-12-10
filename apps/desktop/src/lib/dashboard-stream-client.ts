import type { DashboardStreamFrame, FilterValues } from '@etlo/engine'
import { markUnauthorized } from '~/lib/session'

export interface StreamDashboardOptions {
  priority?: readonly string[]
  known?: Readonly<Record<string, string>>
  signal?: AbortSignal
  onFrame: (frame: DashboardStreamFrame) => void
}

async function readNdjson(
  body: NonNullable<Response['body']>,
  onFrame: (frame: DashboardStreamFrame) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (buffered + value).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() !== '') onFrame(JSON.parse(line) as DashboardStreamFrame)
      }
    }
    if (buffered.trim() !== '' && !signal?.aborted) onFrame(JSON.parse(buffered) as DashboardStreamFrame)
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function dashboardStreamQuery(
  filters: FilterValues,
  priority: readonly string[] | undefined,
  known: Readonly<Record<string, string>> | undefined,
) {
  const params = new URLSearchParams()
  if (Object.keys(filters).length > 0) params.set('filters', JSON.stringify(filters))
  if (priority && priority.length > 0) params.set('priority', priority.join(','))
  if (known && Object.keys(known).length > 0) params.set('known', JSON.stringify(known))
  const text = params.toString()
  return text === '' ? '' : `?${text}`
}

export async function fetchDashboardStream(
  baseUrl: string,
  headers: Record<string, string>,
  id: string,
  filters: FilterValues,
  { priority, known, signal, onFrame }: StreamDashboardOptions,
  createError: (message: string, status: number) => Error,
): Promise<void> {
  const query = dashboardStreamQuery(filters, priority, known)
  const response = await fetch(`${baseUrl}/api/dashboards/${encodeURIComponent(id)}/stream${query}`, {
    headers,
    credentials: 'same-origin',
    signal,
  })
  if (response.status === 401) markUnauthorized()
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null
    throw createError(body?.error ?? response.statusText, response.status)
  }
  if (!response.body) throw createError('Dashboard stream returned no body', response.status)
  await readNdjson(response.body, onFrame, signal)
}
