import { EngineError } from '~/lib/engine'

export const readersChanged = (error: Error | null) =>
  error instanceof EngineError && error.status === 409 ? error : null

export type DeleteErrorMove = 'fetch-readers-again' | 'report'

export const deleteErrorMove = (error: Error): DeleteErrorMove =>
  readersChanged(error) ? 'fetch-readers-again' : 'report'
