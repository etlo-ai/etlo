import {
  COMPUTED_SCOPES,
  DISCOVERED_SCOPES,
  FILE_URL_SCOPES,
  ITEM_SCOPES,
  knownScope,
  LONE_EXPRESSION,
  PAGE_SCOPES,
  PARAM_SCOPES,
  RECORDS_HOOK_SCOPES,
  Template,
  type ExpressionReference,
} from './expressions.ts'
import { EXPORT_CREATE_SCOPES, EXPORT_POLL_SCOPES, EXPORT_RESULT_SCOPES } from './spec-export.ts'
import type { ConnectorSpec, StreamSpec, StreamTemplateSpec } from './spec.ts'
import type { SpecPath, TemplateAt } from './spec-templates.ts'

export interface SpecProblem {
  path: SpecPath
  message: string
}

export const problem = (path: SpecPath, message: string): SpecProblem => ({ path, message })

export type ConfigFields = Map<string, ConnectorSpec['config'][number]>

export type StreamScope = {
  stream: string
  names: string[]
  incremental: boolean
  dynamicSchema: boolean
  hasExport: boolean
} | null

export interface StreamAt {
  path: SpecPath
  where: string
}

export const streamAt = (stream: StreamSpec, i: number): StreamAt => ({
  path: ['streams', i],
  where: `streams.${stream.name}`,
})

export const streamTemplateAt = (template: StreamTemplateSpec, i: number): StreamAt => ({
  path: ['streamTemplates', i],
  where: `streamTemplates.${template.id}`,
})

export function templateProblems(at: TemplateAt, fields: ConfigFields, inStream: StreamScope) {
  const { path, text } = at
  const template = Template.parse(text)
  if ('error' in template) return [problem(path, template.error)]
  const whole = template.readsWholeInput()
  const problems = template
    .references()
    .filter((reference) => !whole || reference.key !== undefined || !knownScope(reference.scope))
    .flatMap((reference) => referenceProblems(at, reference, fields, inStream))
  if (whole && at.secrets !== 'read') {
    const message =
      `"${text}" reads the whole input with $ or $$, secrets with it, which ${at.secrets.site} can't: read ` +
      'what it needs by name, e.g. {{ config.key }}'
    problems.push(problem(path, message))
  }
  if (!at.allowsList) {
    for (const { scope, key } of template.plainReferences()) {
      const field = key === undefined ? undefined : fields.get(key)
      if (scope !== 'config' || field?.type !== 'list') continue
      problems.push(
        problem(
          path,
          `"${text}" uses config.${key}, a list, as text; join it, e.g. {{ $join(config.${key}, ',') }}, ` +
            'or let it feed a list partition (partition.config)',
        ),
      )
    }
  }
  return problems
}

function unknownScopeProblem({ path, text, scopes = [], secrets }: TemplateAt, scope: string): SpecProblem {
  const names = ['config.key', ...(secrets === 'read' ? ['secrets.key'] : []), 'partition.name', ...scopes]
  const sites = siteOfScope(scope)
  return problem(
    path,
    `"${text}" reads "${scope}", which an expression's input doesn't have here; read ${names.join(', ')}` +
      (sites ? `. ${scope} is read only in ${sites}` : ''),
  )
}

function configReferenceProblems(
  path: SpecPath,
  text: string,
  scope: string,
  key: string | undefined,
  fields: ConfigFields,
): SpecProblem[] {
  if (!['config', 'secrets'].includes(scope) || key === undefined) return []
  const field = fields.get(key)
  if (!field) return [problem(path, `"${text}" uses ${scope}.${key}, which isn't in config`)]
  if ((field.type === 'secret') !== (scope === 'secrets')) {
    return [problem(path, `"${text}" should use ${field.type === 'secret' ? 'secrets' : 'config'}.${key}`)]
  }
  return []
}

function streamScopeProblem(
  path: SpecPath,
  text: string,
  scope: string,
  inStream: StreamScope,
): SpecProblem | undefined {
  switch (scope) {
    case 'window':
      return inStream?.incremental
        ? undefined
        : problem(
            path,
            `"${text}" reads window, which needs incremental: only an incremental read has a time window`,
          )
    case 'cursor':
      return inStream?.incremental
        ? undefined
        : problem(
            path,
            `"${text}" reads cursor, which needs incremental: only an incremental read has a cursor`,
          )
    case 'discovered':
      return inStream?.dynamicSchema
        ? undefined
        : problem(
            path,
            `"${text}" reads discovered, which needs schemaFrom: only a stream with schemaFrom has discovered fields`,
          )
    case 'export':
    case 'exportHeaders':
      return inStream?.hasExport
        ? undefined
        : problem(
            path,
            `"${text}" reads ${scope}, which needs export: only a stream with an export job has an export response`,
          )
    default:
      return undefined
  }
}

function referenceProblems(
  at: TemplateAt,
  { scope, key }: ExpressionReference,
  fields: ConfigFields,
  inStream: StreamScope,
): SpecProblem[] {
  const { path, text, scopes = [], secrets } = at
  if (!knownScope(scope, scopes)) return [unknownScopeProblem(at, scope)]
  if (scope === 'secrets' && secrets !== 'read') {
    return [problem(path, `"${text}" reads secrets, which ${secrets.site} can't: ${secrets.instead}`)]
  }
  if (scope === 'partition') return partitionReadProblems(path, text, key, inStream)
  const scopeIssue = streamScopeProblem(path, text, scope, inStream)
  if (scopeIssue) return [scopeIssue]
  return configReferenceProblems(path, text, scope, key, fields)
}

function siteOfScope(scope: string) {
  const sites: [string[], string][] = [
    [PAGE_SCOPES, "a pagination's token or url"],
    [PARAM_SCOPES, "a stream's params"],
    [DISCOVERED_SCOPES, "a stream's path, params, headers and body"],
    [ITEM_SCOPES, 'a stream template'],
    [COMPUTED_SCOPES, "a stream's computed and filter"],
    [RECORDS_HOOK_SCOPES, "a stream's records expression"],
    [FILE_URL_SCOPES, "a stream's file url"],
    [EXPORT_CREATE_SCOPES, 'export.create'],
    [EXPORT_POLL_SCOPES, 'export.poll'],
    [EXPORT_RESULT_SCOPES, "an export stream's path, params, headers, body and file url"],
  ]
  const reading = sites.filter(([scopes]) => scopes.includes(scope)).map(([, site]) => site)
  return reading.length > 0 ? new Intl.ListFormat('en').format(reading) : undefined
}

function partitionReadProblems(
  path: SpecPath,
  text: string,
  key: string | undefined,
  partition: StreamScope,
) {
  const what = key === undefined ? 'partition' : `partition.${key}`
  if (!partition) {
    const message = `"${text}" uses ${what}, which only a partitioned stream's path, params, headers and body can use`
    return [problem(path, message)]
  }
  if (key === undefined || partition.names.includes(key)) return []
  const defined =
    partition.names.length > 0 ? `it defines ${partition.names.join(', ')}` : 'it has no partition'
  return [
    problem(
      path,
      `streams.${partition.stream}: "${text}" uses partition.${key}, which the stream's partition doesn't define (${defined})`,
    ),
  ]
}

export function loneExpressionProblems(path: SpecPath, field: string, text: string): SpecProblem[] {
  const template = Template.parse(text)
  if ('error' in template || template.expressionOnly()) return []
  return [problem(path, `${field} "${text}" must be ${LONE_EXPRESSION}`)]
}
