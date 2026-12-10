export type FailpointName =
  | 'sync:after-stage-write'
  | 'sync:before-cursor-save'
  | 'sync:after-duckdb-commit-before-revision'
  | 'sync:before-source-state-save'
  | 'model:after-stage-write'
  | 'model:after-duckdb-publish-before-revision'
  | 'model:after-revision-before-meta-save'

export interface FailpointContext {
  namespace?: string
  stream?: string
  table?: string
  model?: string
}

export type FailpointHook = (point: FailpointName, context: FailpointContext) => void | Promise<void>

export class FailpointTriggeredError extends Error {
  constructor(
    readonly point: FailpointName,
    readonly context: FailpointContext,
    message = `Failpoint triggered at ${point}`,
  ) {
    super(message)
    this.name = 'FailpointTriggeredError'
  }
}

export async function hitFailpoint(
  hook: FailpointHook | undefined,
  point: FailpointName,
  context: FailpointContext,
): Promise<void> {
  if (hook) await hook(point, context)
}
