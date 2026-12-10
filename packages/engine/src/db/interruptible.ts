import type { DuckDBConnection } from '@duckdb/node-api'

const duration = (ms: number) => (ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000} min` : `${ms / 1000}s`)

export async function withTimeout<T>(
  conn: DuckDBConnection,
  ms: number,
  fn: () => Promise<T>,
  onTimeout?: () => void,
  signal?: AbortSignal,
): Promise<T> {
  let timedOut = false
  const stop = () => conn.interrupt()
  const timer = setTimeout(() => {
    timedOut = true
    onTimeout?.()
    stop()
  }, ms)
  signal?.addEventListener('abort', stop)
  try {
    signal?.throwIfAborted()
    return await fn()
  } catch (error) {
    throw timedOut ? new Error(`Query stopped after ${duration(ms)}`) : error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}
