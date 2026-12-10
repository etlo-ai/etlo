import { errorMessage } from '@etlo/connector-sdk'

export const TRUSTING_THE_SYSTEMS_AUTHORITIES = { NODE_USE_SYSTEM_CA: '1' }

export function abortError(message: string) {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

export async function settlesWithin(promise: Promise<unknown>, ms: number) {
  let timer: Timer | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  const settled = promise.then(
    () => true,
    () => true,
  )
  const answer = await Promise.race([settled, timeout])
  clearTimeout(timer)
  return answer
}

export function unexpectedExit(code: number | null, signal: number | NodeJS.Signals | null) {
  const how = signal === null ? `exit code ${code}` : `signal ${signal}`
  return new Error(
    `The connector process exited unexpectedly (${how}). ` +
      'Try again; a connector that exits every time has a bug to fix.',
  )
}

export function crashedWith(reason: Error) {
  return new Error(
    `The connector process crashed: ${reason.name}: ${reason.message}. ` +
      'Try again; a connector that crashes every time has a bug to fix.',
  )
}

export const isChannelClosed = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ERR_IPC_CHANNEL_CLOSED'

export const asError = (reason: unknown) =>
  reason instanceof Error ? reason : new Error(errorMessage(reason))

function memorySize(bytes: number) {
  const megabytes = Math.round(bytes / 1024 ** 2)
  if (megabytes < 1024) return `${megabytes} MB`
  return `${Math.round((megabytes / 1024) * 10) / 10} GB`
}

export function memoryExceededError(limitBytes: number) {
  const limit = memorySize(limitBytes)
  return new Error(
    `The connector used more than ${limit} of memory, the limit for a connector, so it was stopped. ` +
      'A connector that keeps whole responses or every record in memory needs to read in smaller pages.',
  )
}

export function channelKeptRunningError() {
  return new Error(
    'The connector process closed its channel to the engine and kept running, so it was stopped. ' +
      'Try again; a connector that does this every time has a bug to fix.',
  )
}
