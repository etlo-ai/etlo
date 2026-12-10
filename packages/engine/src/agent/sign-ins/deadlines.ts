import { errorMessage } from '@etlo/connector-sdk'
import { withTimeout } from './processes.ts'
import type { CliSessionOptions } from './sign-ins.ts'

const STOP_GRACE_MS = 5_000

export function startStep<T>(step: Promise<T>, session: Pick<CliSessionOptions, 'names' | 'startTimeoutMs'>) {
  const message = `${session.names.cli} didn't start; try again.`
  return withTimeout(step, session.startTimeoutMs, message)
}

export interface CliStop {
  interrupt(): Promise<unknown>
  close(): void
}

export function stopOnAbort(
  signal: AbortSignal,
  stop: CliStop,
  session: Pick<CliSessionOptions, 'names' | 'log'>,
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const onAbort = () => {
    stop.interrupt().catch((error: unknown) => {
      session.log.debug(`${session.names.cli} didn't take the stop: ${errorMessage(error)}`)
    })
    timer = setTimeout(() => stop.close(), STOP_GRACE_MS)
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  return {
    dispose: () => {
      signal.removeEventListener('abort', onAbort)
      clearTimeout(timer)
    },
  }
}
