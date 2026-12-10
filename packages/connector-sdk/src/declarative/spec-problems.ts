import { ITEM_SCOPES, Template } from './expressions.ts'
import { hostShape } from './hosts.ts'
import { partitionNames } from './partitions.ts'
import { templateAsStream, type ConnectorSpec, type StreamTemplateSpec } from './spec.ts'
import { changedOnlyProblems, partitionProblems } from './spec-problems-partitions.ts'
import { bodyProblems, browserPostProblems } from './spec-problems-requests.ts'
import { hiddenProblems, hiddenStreamProblems, optionProblems, setupProblems } from './spec-problems-setup.ts'
import { streamProblems } from './spec-problems-streams.ts'
import {
  problem,
  streamAt,
  streamTemplateAt,
  templateProblems,
  type ConfigFields,
  type SpecProblem,
  type StreamAt,
} from './spec-problems-templates.ts'
import {
  connectorTemplates,
  HOST_SITE,
  streamTemplateIdentityTemplates,
  streamTemplates,
  withExtraScopes,
  type JwtFields,
  type SpecPath,
} from './spec-templates.ts'

export { configKeys, neededKeys, type SpecPath } from './spec-templates.ts'
export { problem, type SpecProblem } from './spec-problems-templates.ts'

function hostEntryProblems(entry: string, path: SpecPath, fields: ConfigFields) {
  const shape = hostShape(entry)
  if ('error' in shape) return [problem(path, shape.error)]
  if (shape.kind === 'fixed') return []
  return templateProblems({ path, text: entry, ...HOST_SITE }, fields, null)
}

function hostProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  const problems = spec.hosts.flatMap((entry, i) => hostEntryProblems(entry, ['hosts', i], fields))
  problems.push(...urlHostProblems(spec, spec.baseUrl, ['baseUrl'], 'baseUrl'))
  if (spec.transport === 'browser') {
    problems.push(...urlHostProblems(spec, spec.browser.startPage, ['browser', 'startPage'], 'start page'))
    const check = spec.browser.signedIn
    if (check && 'page' in check) {
      problems.push(
        ...urlHostProblems(spec, check.page, ['browser', 'signedIn', 'page'], 'sign-in check page'),
      )
    }
  }
  if (spec.auth.type === 'token_exchange') {
    problems.push(...urlHostProblems(spec, spec.auth.url, ['auth', 'url'], 'token endpoint'))
  }
  return problems
}

function urlHostProblems(spec: ConnectorSpec, url: string, path: SpecPath, what: string): SpecProblem[] {
  const template = Template.parse(url)
  if ('error' in template) return []
  if (/^\s*\{\{/.test(url)) return []
  let parsed: URL
  try {
    parsed = new URL(template.withExpressionsAs('x'))
  } catch {
    return [problem(path, `${what} "${url}" is not a valid URL`)]
  }
  const written = /^https?:\/\/([^/?#]*)/i.exec(url)?.[1] ?? ''
  if (written.includes('{{')) return []
  const host = parsed.hostname
  if (spec.hosts.some((h) => host === h || host.endsWith(`.${h}`))) return []
  return [problem(['hosts'], `hosts must include the ${what} host "${host}"`)]
}

function tokenExchangeProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  const credentials = spec.auth.type === 'token_exchange' ? spec.auth.credentials : undefined
  if (credentials?.type !== 'refresh_token') return []
  const key = credentials.refreshToken
  if (fields.get(key)?.type === 'secret') return []
  return [
    problem(
      ['auth', 'credentials', 'refreshToken'],
      `"${key}" must be a secret config field, which holds the refresh token`,
    ),
  ]
}

function signedJwtAt(auth: ConnectorSpec['auth']): { jwt: JwtFields; path: SpecPath } | undefined {
  if (auth.type === 'jwt') return { jwt: auth, path: ['auth'] }
  if (auth.type === 'token_exchange' && auth.credentials.type === 'jwt_bearer') {
    return { jwt: auth.credentials, path: ['auth', 'credentials'] }
  }
  return undefined
}

function signedJwtProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  const at = signedJwtAt(spec.auth)
  if (!at) return []
  const problems: SpecProblem[] = []
  const key = Template.parse(at.jwt.key)
  if (!('error' in key) && !readsSecretField(key, fields)) {
    const message = 'the private key must come from a secret setting, e.g. "{{ secrets.private_key }}"'
    problems.push(problem([...at.path, 'key'], message))
  }
  for (const claim of ['iat', 'exp']) {
    if (!(claim in at.jwt.claims)) continue
    const message = `${claim} is set from the signing time and lifetime; leave it out`
    problems.push(problem([...at.path, 'claims', claim], message))
  }
  return problems
}

const readsSecretField = (template: Template, fields: ConfigFields) =>
  template
    .references()
    .some(({ scope, key }) => scope === 'secrets' && key !== undefined && fields.get(key)?.type === 'secret')

export function specProblems(spec: ConnectorSpec): SpecProblem[] {
  const fields: ConfigFields = new Map(spec.config.map((f) => [f.key, f]))
  const problems = hostProblems(spec, fields)
  for (const template of connectorTemplates(spec)) {
    problems.push(...templateProblems(template, fields, null))
  }
  problems.push(...tokenExchangeProblems(spec, fields))
  problems.push(...signedJwtProblems(spec, fields))
  const streams = spec.streams.map((stream, i) => ({ stream, at: streamAt(stream, i) }))
  for (const { stream, at } of streams) {
    const inStream = {
      stream: stream.name,
      names: partitionNames(spec, stream),
      incremental: stream.incremental !== undefined,
      dynamicSchema: stream.schemaFrom !== undefined,
      hasExport: stream.export !== undefined,
    }
    for (const template of streamTemplates(stream, at.path)) {
      problems.push(...templateProblems(template, fields, inStream))
    }
  }
  problems.push(...streams.flatMap(({ stream, at }) => partitionProblems(spec, stream, at, fields)))
  problems.push(...streams.flatMap(({ stream, at }) => changedOnlyProblems(spec, stream, at)))
  problems.push(...optionProblems(spec, fields))
  problems.push(...hiddenProblems(spec))
  problems.push(...setupProblems(spec, fields))
  problems.push(...streams.flatMap(({ stream, at }) => bodyProblems(stream, at)))
  problems.push(...streams.flatMap(({ stream, at }) => browserPostProblems(spec, stream, at)))

  const names = new Set<string>()
  for (const { stream, at } of streams) {
    if (names.has(stream.name)) {
      problems.push(problem([...at.path, 'name'], `Duplicate stream "${stream.name}"`))
    }
    names.add(stream.name)
    problems.push(...streamProblems(spec, stream, at, fields))
  }
  problems.push(...streamTemplateSpecsProblems(spec, fields))
  return problems
}

function streamTemplateFromProblems(
  spec: ConnectorSpec,
  template: StreamTemplateSpec,
  at: StreamAt,
  fields: ConfigFields,
): SpecProblem[] {
  const problems: SpecProblem[] = []
  if (template.from.type === 'stream') {
    problems.push(
      ...hiddenStreamProblems(
        spec,
        template.from.stream,
        [...at.path, 'from', 'stream'],
        `${at.where}: from.stream`,
      ),
    )
    if (template.defaultSelected === undefined) {
      problems.push(
        problem(
          [...at.path, 'defaultSelected'],
          `${at.where}: defaultSelected is required when from.type is "stream"; set true (opt-out) or false (opt-in)`,
        ),
      )
    }
    return problems
  }
  const field = fields.get(template.from.key)
  const keyPath = [...at.path, 'from', 'key']
  if (!field) {
    return [problem(keyPath, `${at.where}: from.key "${template.from.key}" isn't in config`)]
  }
  if (field.type !== 'structured_list') {
    return [
      problem(
        keyPath,
        `${at.where}: from.key "${template.from.key}" must be a config field of type "structured_list", not "${field.type}"`,
      ),
    ]
  }
  return problems
}

function streamTemplatePathProblems(template: StreamTemplateSpec, at: StreamAt): SpecProblem[] {
  if (template.path !== undefined) return []
  const file = template.file
  const hasExportFile =
    template.export !== undefined && file !== undefined && (file.url !== undefined || file.urls !== undefined)
  if (hasExportFile) return []
  const message =
    template.export !== undefined
      ? `${at.where}: an export stream without path needs file.url or file.urls to download from the export response; add path, or set file.url / file.urls`
      : `${at.where}: a stream template needs a path, or an export job with file.url / file.urls`
  return [problem([...at.path, 'path'], message)]
}

function streamTemplateSpecsProblems(spec: ConnectorSpec, fields: ConfigFields): SpecProblem[] {
  if (spec.streamTemplates.length === 0) return []
  if (spec.transport !== 'http') {
    return [
      problem(
        ['streamTemplates'],
        'streamTemplates discovers streams over HTTP, so only a connector with transport "http" has it; remove streamTemplates',
      ),
    ]
  }
  const problems: SpecProblem[] = []
  const ids = new Set<string>()
  for (const [i, template] of spec.streamTemplates.entries()) {
    const at = streamTemplateAt(template, i)
    if (ids.has(template.id)) {
      problems.push(problem([...at.path, 'id'], `Duplicate stream template "${template.id}"`))
    }
    ids.add(template.id)
    problems.push(...streamTemplateFromProblems(spec, template, at, fields))
    problems.push(...streamTemplatePathProblems(template, at))
    for (const site of streamTemplateIdentityTemplates(template, at.path)) {
      problems.push(...templateProblems(site, fields, null))
    }
    const asStream = templateAsStream(template, template.id)
    const inStream = {
      stream: template.id,
      names: partitionNames(spec, asStream),
      incremental: template.incremental !== undefined,
      dynamicSchema: template.schemaFrom !== undefined,
      hasExport: template.export !== undefined,
    }
    for (const site of withExtraScopes(streamTemplates(asStream, at.path), ITEM_SCOPES)) {
      problems.push(...templateProblems(site, fields, inStream))
    }
    problems.push(...partitionProblems(spec, asStream, at, fields))
    problems.push(...changedOnlyProblems(spec, asStream, at))
    problems.push(...bodyProblems(asStream, at))
    problems.push(...streamProblems(spec, asStream, at, fields, ITEM_SCOPES))
  }
  return problems
}
