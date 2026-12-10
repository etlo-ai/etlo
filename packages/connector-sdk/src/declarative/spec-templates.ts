import {
  COMPUTED_SCOPES,
  DISCOVERED_SCOPES,
  FILE_URL_SCOPES,
  ITEM_SCOPES,
  PAGE_SCOPES,
  PARAM_SCOPES,
  RECORDS_HOOK_SCOPES,
  Template,
  type ExpressionReference,
} from './expressions.ts'
import { partitionParts } from './partitions.ts'
import {
  EXPORT_CREATE_SCOPES,
  EXPORT_POLL_SCOPES,
  EXPORT_RESPONSE_SCOPES,
  EXPORT_RESULT_SCOPES,
} from './spec-export.ts'
import {
  recordsRead,
  templateAsStream,
  type BrowserSettings,
  type ConnectorSpec,
  type ExportJobSpec,
  type ExportRequestSpec,
  type SignedJwtAuth,
  type StreamSpec,
  type StreamTemplateSpec,
} from './spec.ts'

export type SpecPath = (string | number)[]

interface SecretsRefused {
  site: string
  instead: string
}

export interface TemplateAt {
  path: SpecPath
  text: string
  scopes?: readonly string[]
  allowsList?: true
  whenMissing: 'fails' | 'omitted' | 'unsent' | 'none'
  secrets: 'read' | SecretsRefused
}

type TemplateSite = Omit<TemplateAt, 'path' | 'text'>

export type JwtFields = Pick<SignedJwtAuth, 'key' | 'header' | 'claims'>

const AUTH_SITE = { whenMissing: 'fails', secrets: 'read' } as const
const SENT_WHEN_SET = { whenMissing: 'unsent', secrets: 'read' } as const

const CREDENTIAL_GOES_IN_AUTH =
  'only auth sends a credential. Send a token with bearer, header, query or basic auth, and a second one with ' +
  "auth.extra; an id that isn't a credential is a config setting"

const URL_SITE = {
  whenMissing: 'fails',
  secrets: { site: 'a URL', instead: CREDENTIAL_GOES_IN_AUTH },
} as const satisfies TemplateSite

export const HOST_SITE = {
  whenMissing: 'fails',
  secrets: { site: 'a host', instead: 'read it from a config setting, e.g. {{ config.url }}' },
} as const satisfies TemplateSite

const tableSite = (site: string, scopes: readonly string[], whenMissing: TemplateAt['whenMissing']) =>
  ({
    scopes,
    whenMissing,
    secrets: { site, instead: 'what it returns lands in a table. Send a credential with auth instead' },
  }) satisfies TemplateSite

const headerSite = (name: string): TemplateSite => ({
  whenMissing: 'fails',
  secrets: {
    site: 'a request header',
    instead:
      `only auth sends a credential. Send it with auth: { "type": "header", "name": "${name}", "value": ` +
      `"{{ secrets.key }}" }, or as auth.extra.headers.${name} beside another auth type`,
  },
})

const paramSite = (name: string): TemplateSite => ({
  scopes: PARAM_SCOPES,
  whenMissing: 'omitted',
  secrets: {
    site: 'a request param',
    instead:
      `only auth sends a credential. Send it with auth: { "type": "query", "name": "${name}", "value": ` +
      `"{{ secrets.key }}" }, or as auth.extra.params.${name} beside another auth type`,
  },
})

const BODY_SITE = {
  whenMissing: 'fails',
  secrets: {
    site: 'a request body',
    instead:
      'only auth sends a credential. Send it as a field of auth.extra.body, which joins every JSON body',
  },
} as const satisfies TemplateSite

const PAGE_SITE = {
  scopes: PAGE_SCOPES,
  whenMissing: 'omitted',
  secrets: { site: "a pagination's token or url", instead: CREDENTIAL_GOES_IN_AUTH },
} as const satisfies TemplateSite

const START_SITE = {
  whenMissing: 'fails',
  secrets: { site: "an incremental's start", instead: CREDENTIAL_GOES_IN_AUTH },
} as const satisfies TemplateSite

const COMPUTED_SITE = tableSite('a computed field', COMPUTED_SCOPES, 'none')
const FILTER_SITE = tableSite('a filter', COMPUTED_SCOPES, 'none')
const RECORDS_HOOK_SITE = tableSite('a records expression', RECORDS_HOOK_SCOPES, 'none')
const OPTION_SITE = tableSite("a setting's options", ['record'], 'fails')
const ACCOUNT_SITE = tableSite('the account', ['record'], 'fails')
const SCHEMA_FROM_LIST_SITE = {
  ...tableSite('schemaFrom.from', [], 'none'),
  allowsList: true as const,
} satisfies TemplateSite
const SCHEMA_FROM_PARTITION_SITE = tableSite('schemaFrom.partition', [], 'fails')
const SCHEMA_FROM_MAPPING_SITE = tableSite('schemaFrom', ['record'], 'none')
const STREAM_SCOPES = [...DISCOVERED_SCOPES, ...EXPORT_RESULT_SCOPES]
const STREAM_URL_SITE = { ...URL_SITE, scopes: STREAM_SCOPES } as const satisfies TemplateSite
const STREAM_BODY_SITE = { ...BODY_SITE, scopes: STREAM_SCOPES } as const satisfies TemplateSite
const streamHeaderSite = (name: string): TemplateSite => ({ ...headerSite(name), scopes: STREAM_SCOPES })
const streamParamSite = (name: string): TemplateSite => ({
  ...paramSite(name),
  scopes: [...PARAM_SCOPES, ...STREAM_SCOPES],
})

const exportRequestTemplates = (
  request: ExportRequestSpec,
  at: SpecPath,
  scopes: readonly string[],
): TemplateAt[] => [
  { path: [...at, 'path'], text: request.path, ...URL_SITE, scopes },
  ...mapTemplates([...at, 'params'], request.params, (key) => ({ ...paramSite(key), scopes })),
  ...mapTemplates([...at, 'headers'], request.headers, (key) => ({ ...headerSite(key), scopes })),
  ...jsonStrings(request.body, [...at, 'body'], { ...BODY_SITE, scopes }),
]

const exportResponseSite = (site: string): TemplateSite => ({
  scopes: EXPORT_RESPONSE_SCOPES,
  whenMissing: 'none',
  secrets: { site, instead: CREDENTIAL_GOES_IN_AUTH },
})

function exportTemplates(exp: ExportJobSpec | undefined, at: SpecPath): TemplateAt[] {
  if (!exp) return []
  const found = [
    ...exportRequestTemplates(exp.create, [...at, 'create'], EXPORT_CREATE_SCOPES),
    ...exportRequestTemplates(exp.poll, [...at, 'poll'], EXPORT_POLL_SCOPES),
  ]
  if (exp.status.includes('{{')) {
    found.push({ path: [...at, 'status'], text: exp.status, ...exportResponseSite("an export's status") })
  }
  if (exp.error?.includes('{{')) {
    found.push({ path: [...at, 'error'], text: exp.error, ...exportResponseSite("an export's error") })
  }
  if (exp.jobId?.includes('{{')) {
    found.push({ path: [...at, 'jobId'], text: exp.jobId, ...exportResponseSite("an export's jobId") })
  }
  return found
}

const fileUrlSite = (stream: StreamSpec, site: string): TemplateSite => ({
  scopes:
    stream.export !== undefined && stream.path === undefined
      ? EXPORT_RESULT_SCOPES
      : [...FILE_URL_SCOPES, ...EXPORT_RESULT_SCOPES],
  whenMissing: 'fails',
  secrets: {
    site,
    instead: 'the file may be on another host, which is never sent one. Send a credential with auth instead',
  },
})

const CREDENTIAL_TEMPLATES = ['clientId', 'clientSecret', 'username', 'password'] as const

const mapTemplates = (
  path: SpecPath,
  map: Record<string, string>,
  site: TemplateSite | ((key: string) => TemplateSite),
): TemplateAt[] =>
  Object.entries(map).map(([key, text]) => ({
    path: [...path, key],
    text,
    ...(typeof site === 'function' ? site(key) : site),
  }))

const optionalTemplate = (path: SpecPath, text: string | undefined, site: TemplateSite): TemplateAt[] =>
  text === undefined ? [] : [{ path, text, ...site }]

function browserTemplates(browser: BrowserSettings): TemplateAt[] {
  const check = browser.signedIn
  const checked = !check
    ? []
    : 'page' in check
      ? [{ path: ['browser', 'signedIn', 'page'], text: check.page, ...URL_SITE }]
      : [{ path: ['browser', 'signedIn', 'request'], text: check.request, ...URL_SITE }]
  return [{ path: ['browser', 'startPage'], text: browser.startPage, ...URL_SITE }, ...checked]
}

export function connectorTemplates(spec: ConnectorSpec): TemplateAt[] {
  return [
    { path: ['baseUrl'], text: spec.baseUrl, ...URL_SITE },
    ...(spec.transport === 'browser' ? browserTemplates(spec.browser) : []),
    ...authTemplates(spec.auth),
    ...mapTemplates(['headers'], spec.headers, headerSite),
  ]
}

function authTemplates(auth: ConnectorSpec['auth']): TemplateAt[] {
  return [...credentialTemplates(auth), ...extraTemplates(auth.extra)]
}

const extraTemplates = (extra: ConnectorSpec['auth']['extra']): TemplateAt[] => [
  ...mapTemplates(['auth', 'extra', 'headers'], extra.headers, SENT_WHEN_SET),
  ...mapTemplates(['auth', 'extra', 'params'], extra.params, SENT_WHEN_SET),
  ...mapTemplates(['auth', 'extra', 'body'], extra.body, SENT_WHEN_SET),
]

function credentialTemplates(auth: ConnectorSpec['auth']): TemplateAt[] {
  if (auth.type === 'jwt') return jwtTemplates(auth, ['auth'])
  if (auth.type !== 'token_exchange') {
    const sentWhenSet = auth.type === 'header' || auth.type === 'query'
    return Object.entries(auth).flatMap(([key, value]) => {
      if (typeof value !== 'string') return []
      const site = sentWhenSet && key === 'value' ? SENT_WHEN_SET : AUTH_SITE
      return [{ path: ['auth', key], text: value, ...site }]
    })
  }
  const credentials: { type: string } & Partial<Record<(typeof CREDENTIAL_TEMPLATES)[number], string>> =
    auth.credentials
  const templates: TemplateAt[] = CREDENTIAL_TEMPLATES.flatMap((key) => {
    const text = credentials[key]
    return text === undefined ? [] : [{ path: ['auth', 'credentials', key], text, ...AUTH_SITE }]
  })
  if (auth.credentials.type === 'jwt_bearer') {
    templates.push(...jwtTemplates(auth.credentials, ['auth', 'credentials']))
  }
  return [
    { path: ['auth', 'url'], text: auth.url, ...AUTH_SITE },
    ...templates,
    ...mapTemplates(['auth', 'params'], auth.params, AUTH_SITE),
    ...mapTemplates(['auth', 'headers'], auth.headers, AUTH_SITE),
    ...jsonStrings(auth.body, ['auth', 'body'], AUTH_SITE),
  ]
}

const jwtTemplates = (jwt: JwtFields, path: SpecPath): TemplateAt[] => [
  { path: [...path, 'key'], text: jwt.key, ...AUTH_SITE },
  ...mapTemplates([...path, 'header'], jwt.header, AUTH_SITE),
  ...jsonStrings(jwt.claims, [...path, 'claims'], AUTH_SITE),
]

function jsonStrings(value: unknown, path: SpecPath, site: TemplateSite): TemplateAt[] {
  if (typeof value === 'string') return [{ path, text: value, ...site }]
  if (Array.isArray(value)) return value.flatMap((item, i) => jsonStrings(item, [...path, i], site))
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => jsonStrings(item, [...path, key], site))
  }
  return []
}

function streamRecordTemplates(stream: StreamSpec, at: SpecPath): TemplateAt[] {
  const read = recordsRead(stream)
  return [
    ...(read.kind === 'hook'
      ? [{ path: [...at, 'records'], text: read.expression, ...RECORDS_HOOK_SITE }]
      : []),
    ...mapTemplates([...at, 'computed'], stream.computed, COMPUTED_SITE),
    ...optionalTemplate([...at, 'filter'], stream.filter, FILTER_SITE),
  ]
}

export function streamTemplates(stream: StreamSpec, at: SpecPath): TemplateAt[] {
  return [
    ...exportTemplates(stream.export, [...at, 'export']),
    ...optionalTemplate([...at, 'path'], stream.path, STREAM_URL_SITE),
    ...mapTemplates([...at, 'params'], stream.params, streamParamSite),
    ...mapTemplates([...at, 'headers'], stream.headers, streamHeaderSite),
    ...jsonStrings(stream.body, [...at, 'body'], STREAM_BODY_SITE),
    ...mapTemplates([...at, 'tombstones', 'params'], stream.tombstones?.params ?? {}, paramSite),
    ...stream.lookups.map((lookup, i) => ({
      path: [...at, 'lookups', i, 'path'],
      text: lookup.path,
      ...URL_SITE,
    })),
    ...paginationTemplates(stream.pagination, [...at, 'pagination']),
    ...optionalTemplate([...at, 'file', 'url'], stream.file?.url, fileUrlSite(stream, "a file's url")),
    ...optionalTemplate([...at, 'file', 'urls'], stream.file?.urls, fileUrlSite(stream, "a file's urls")),
    ...optionalTemplate([...at, 'incremental', 'start'], stream.incremental?.start, START_SITE),
    ...streamRecordTemplates(stream, at),
  ]
}

export function schemaFromSourceTemplates(stream: StreamSpec, at: SpecPath): TemplateAt[] {
  const schemaFrom = stream.schemaFrom
  if (!schemaFrom) return []
  const base = [...at, 'schemaFrom']
  return [
    ...optionalTemplate([...base, 'from'], schemaFrom.from, SCHEMA_FROM_LIST_SITE),
    ...mapTemplates([...base, 'partition'], schemaFrom.partition ?? {}, SCHEMA_FROM_PARTITION_SITE),
  ]
}

export function schemaFromMappingTemplates(stream: StreamSpec, at: SpecPath): TemplateAt[] {
  const schemaFrom = stream.schemaFrom
  if (!schemaFrom) return []
  const base = [...at, 'schemaFrom']
  return [
    { path: [...base, 'name'], text: schemaFrom.name, ...SCHEMA_FROM_MAPPING_SITE },
    ...optionalTemplate([...base, 'path'], schemaFrom.path, SCHEMA_FROM_MAPPING_SITE),
    ...optionalTemplate([...base, 'type'], schemaFrom.type, SCHEMA_FROM_MAPPING_SITE),
    ...optionalTemplate([...base, 'description'], schemaFrom.description, SCHEMA_FROM_MAPPING_SITE),
  ]
}

function paginationTemplates(pagination: StreamSpec['pagination'], at: SpecPath): TemplateAt[] {
  if (pagination.type === 'cursor' && pagination.token !== undefined) {
    return [{ path: [...at, 'token'], text: pagination.token, ...PAGE_SITE }]
  }
  if (pagination.type === 'next_url' && pagination.url !== undefined) {
    return [{ path: [...at, 'url'], text: pagination.url, ...PAGE_SITE }]
  }
  return []
}

function optionTemplates(
  options: { value?: string; label?: string } | undefined,
  path: SpecPath,
): TemplateAt[] {
  const found: TemplateAt[] = []
  for (const key of ['value', 'label'] as const) {
    const text = options?.[key]
    if (text !== undefined) found.push({ path: [...path, 'options', key], text, ...OPTION_SITE })
  }
  return found
}

export function recordTemplates(spec: ConnectorSpec): TemplateAt[] {
  const found: TemplateAt[] = []
  for (const [i, field] of spec.config.entries()) {
    found.push(...optionTemplates(field.options, ['config', i]))
    if (field.type !== 'structured_list') continue
    for (const [j, sub] of (field.fields ?? []).entries()) {
      found.push(...optionTemplates(sub.options, ['config', i, 'fields', j]))
    }
  }
  const account = spec.account
  if (account) {
    found.push({ path: ['account', 'id'], text: account.id, ...ACCOUNT_SITE })
    found.push({ path: ['account', 'label'], text: account.label, ...ACCOUNT_SITE })
  }
  return found
}

function listSources(stream: StreamSpec): { config?: string }[] {
  const partition = stream.partition
  if (!partition) return []
  const sources: { type: string; config?: string }[] = []
  for (const part of partitionParts(partition)) {
    if (part.type === 'union') sources.push(...part.from)
    else sources.push(part)
  }
  return sources.filter((source) => source.type === 'list')
}

const STREAM_TEMPLATE_NAME_SITE = tableSite("a stream template's name", ITEM_SCOPES, 'fails')
const STREAM_TEMPLATE_SOURCE_ID_SITE = tableSite("a stream template's sourceId", ITEM_SCOPES, 'fails')

export const withExtraScopes = (sites: TemplateAt[], extra: readonly string[]): TemplateAt[] =>
  extra.length === 0 ? sites : sites.map((site) => ({ ...site, scopes: [...(site.scopes ?? []), ...extra] }))

export function streamTemplateIdentityTemplates(template: StreamTemplateSpec, at: SpecPath): TemplateAt[] {
  return [
    { path: [...at, 'name'], text: template.name, ...STREAM_TEMPLATE_NAME_SITE },
    { path: [...at, 'sourceId'], text: template.sourceId, ...STREAM_TEMPLATE_SOURCE_ID_SITE },
  ]
}

function streamTemplateStreamTemplates(template: StreamTemplateSpec, at: SpecPath): TemplateAt[] {
  const asStream = templateAsStream(template, template.id)
  return withExtraScopes(
    [
      ...streamTemplates(asStream, at),
      ...schemaFromSourceTemplates(asStream, at),
      ...schemaFromMappingTemplates(asStream, at),
    ],
    ITEM_SCOPES,
  )
}

const specTemplates = (spec: ConnectorSpec) => [
  ...spec.hosts.map((text, i) => ({ path: ['hosts', i], text, ...HOST_SITE })),
  ...connectorTemplates(spec),
  ...spec.streams.flatMap((stream, i) => [
    ...streamTemplates(stream, ['streams', i]),
    ...schemaFromSourceTemplates(stream, ['streams', i]),
    ...schemaFromMappingTemplates(stream, ['streams', i]),
  ]),
  ...spec.streamTemplates.flatMap((template, i) => [
    ...streamTemplateIdentityTemplates(template, ['streamTemplates', i]),
    ...streamTemplateStreamTemplates(template, ['streamTemplates', i]),
  ]),
]

export function configKeys(spec: ConnectorSpec) {
  const reads = specTemplates(spec).flatMap((at) => templateReads(at.text))
  const keys = readKeys(spec, reads)
  const allStreams = [
    ...spec.streams,
    ...spec.streamTemplates.map((template) => templateAsStream(template, template.id)),
  ]
  for (const source of allStreams.flatMap(listSources)) {
    if (source.config !== undefined) keys.add(source.config)
  }
  for (const template of spec.streamTemplates) {
    if (template.from.type === 'config') keys.add(template.from.key)
  }
  const refreshToken = refreshTokenKey(spec)
  if (refreshToken !== undefined) keys.add(refreshToken)
  return keys
}

export function neededKeys(spec: ConnectorSpec) {
  const reads = specTemplates(spec).flatMap(neededReads)
  const keys = readKeys(spec, reads)
  const refreshToken = refreshTokenKey(spec)
  if (refreshToken !== undefined) keys.add(refreshToken)
  return keys
}

function neededReads(at: TemplateAt) {
  if (at.whenMissing === 'fails') return templateReads(at.text)
  if (at.whenMissing === 'none' || at.whenMissing === 'unsent') return []
  const template = Template.parse(at.text)
  if ('error' in template) return []
  return template.plainReferences().filter((reference) => reference.scope === 'secrets')
}

export function templateReads(text: string) {
  const template = Template.parse(text)
  return 'error' in template ? [] : template.references()
}

export function readKeys(spec: ConnectorSpec, reads: ExpressionReference[]) {
  const keys = new Set<string>()
  for (const { scope, key } of reads) {
    if (scope !== 'config' && scope !== 'secrets') continue
    if (key !== undefined) {
      keys.add(key)
      continue
    }
    const secrets = scope === 'secrets'
    for (const field of spec.config) if ((field.type === 'secret') === secrets) keys.add(field.key)
  }
  return keys
}

export function refreshTokenKey(spec: ConnectorSpec) {
  const auth = spec.auth
  if (auth.type !== 'token_exchange' || auth.credentials.type !== 'refresh_token') return undefined
  return auth.credentials.refreshToken
}
