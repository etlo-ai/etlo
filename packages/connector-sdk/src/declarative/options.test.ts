import { expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput, type HttpConnectorSpecInput } from './interpreter.ts'

const repository = {
  type: 'object' as const,
  properties: { id: { type: 'integer' as const }, full_name: { type: 'string' as const } },
}

function spec(overrides: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'code',
    name: 'Code',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      {
        key: 'repositories',
        label: 'Repositories',
        type: 'list',
        required: true,
        options: {
          values: [{ value: 'acme/handbook', label: 'The handbook' }],
          stream: 'accessible_repository',
          value: '{{ record.full_name }}',
          label: "{{ record.full_name & ' (' & record.id & ')' }}",
        },
      },
    ],
    setup: {
      steps: [
        { title: 'Create a token', fields: ['token'] },
        { title: 'Pick repositories', fields: ['repositories'] },
      ],
    },
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    account: { stream: 'viewer', id: '{{ record.id }}', label: '{{ record.login }}' },
    streams: [
      {
        name: 'viewer',
        hidden: true,
        single: true,
        path: '/user',
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, login: { type: 'string' } },
        },
      },
      { name: 'accessible_repository', hidden: true, path: '/user/repos', schema: repository },
      {
        name: 'issue',
        path: '/repos/{{ partition.repository }}/issues',
        partition: { type: 'list', name: 'repository', config: 'repositories' },
        primaryKey: ['number'],
        schema: { type: 'object', properties: { number: { type: 'integer' } } },
      },
    ],
    ...overrides,
  }
}

function problemsOf(input: ConnectorSpecInput) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems : []
}

test('a spec with options on a list field and an account is accepted', () => {
  const parsed = parseConnectorSpec(spec())
  expect(parsed).toHaveProperty('spec')
  if (!('spec' in parsed)) return
  expect(parsed.spec.config[1]?.options?.stream).toBe('accessible_repository')
  expect(parsed.spec.account).toEqual({
    stream: 'viewer',
    id: '{{ record.id }}',
    label: '{{ record.login }}',
  })
  expect(parsed.facts.streams.map(({ stream }) => stream.name)).toEqual(['issue'])
})

type ConfigFieldInput = NonNullable<ConnectorSpecInput['config']>[number]

function withOptions(options: ConfigFieldInput['options'], type: ConfigFieldInput['type'] = 'list') {
  const [token, repositories] = spec().config!
  return spec({ config: [token!, { ...repositories!, type, options }] })
}

test('options need values or a stream, a stream needs a value, and only string and list fields take them', () => {
  expect(problemsOf(withOptions({ values: [{ value: 'acme/api' }] }))).toEqual([
    {
      path: ['streams', 1, 'hidden'],
      message:
        "streams.accessible_repository: it's hidden, but no stream reads it as a parent, no setting takes its " +
        "options and it isn't the account; remove it, or remove hidden",
    },
  ])
  expect(problemsOf(withOptions({}))).toContainEqual({
    path: ['config', 1, 'options'],
    message: 'config.repositories: options needs values, a stream, or both',
  })
  expect(problemsOf(withOptions({ stream: 'accessible_repository' }))).toEqual([
    {
      path: ['config', 1, 'options', 'value'],
      message:
        "config.repositories: options.value is needed with options.stream: the template giving each record's " +
        'value, e.g. "{{ record.id }}"',
    },
  ])
  expect(problemsOf(withOptions({ values: [{ value: 'a' }], value: '{{ record.id }}' }))).toContainEqual({
    path: ['config', 1, 'options', 'value'],
    message:
      'config.repositories: options.value and options.label read the records of options.stream; set stream',
  })
  expect(problemsOf(withOptions({ values: [{ value: '10' }] }, 'number'))).toContainEqual({
    path: ['config', 1, 'options'],
    message: 'config.repositories: only a string or list setting takes options, not a number',
  })
})

test("an option stream and the account read no picker's value, there or in what every request sends", () => {
  const base = spec()
  const workspace: ConfigFieldInput = {
    key: 'workspace',
    label: 'Workspace',
    type: 'string',
    options: { values: [{ value: 'main' }] },
  }
  const [viewer, listing, issue] = base.streams
  const dependent = spec({
    config: [...base.config!, workspace],
    headers: { 'X-Workspace': '{{ config.workspace }}' },
    streams: [
      { ...viewer!, params: { workspace: '{{ config.workspace }}' } },
      { ...listing!, path: '/workspaces/{{ config.workspace }}/repos' },
      issue!,
    ],
  })
  expect(problemsOf(dependent)).toEqual([
    {
      path: ['headers', 'X-Workspace'],
      message:
        '"{{ config.workspace }}" reads config.workspace, a setting with options, and every request sends it; ' +
        "the requests for options and the account can't depend on what is picked",
    },
    {
      path: ['streams', 0, 'params', 'workspace'],
      message:
        'streams.viewer: "{{ config.workspace }}" reads config.workspace, a setting with options; a stream read ' +
        "for options or the account can't depend on what is picked",
    },
    {
      path: ['streams', 1, 'path'],
      message:
        'streams.accessible_repository: "/workspaces/{{ config.workspace }}/repos" reads config.workspace, a ' +
        "setting with options; a stream read for options or the account can't depend on what is picked",
    },
  ])
})

test('with setup steps, a field with options is in a later one than every secret its option stream reads', () => {
  const later = {
    path: ['config', 1, 'options'],
    message:
      'config.repositories: its options are read with secrets.token, so they load only once it is filled in; put ' +
      'repositories in the fields of a setup step after the one holding token',
  }
  const together = {
    steps: [
      { title: 'Create a token', url: 'https://example.com/tokens', fields: ['token', 'repositories'] },
    ],
  }
  expect(problemsOf(spec({ setup: together }))).toEqual([later])
  const outside = { steps: [{ title: 'Open the settings', url: 'https://example.com/settings' }] }
  expect(problemsOf(spec({ setup: outside }))).toEqual([later])
  expect(problemsOf(spec({ setup: undefined }))).toEqual([])
  const lone = { steps: [{ title: 'Create a token', fields: ['token'] }] }
  expect(problemsOf(spec({ setup: lone }))).toEqual([])
  const fixed = withOptions({ values: [{ value: 'acme/api' }] })
  const unused = fixed.streams.filter((stream) => stream.name !== 'accessible_repository')
  expect(problemsOf({ ...fixed, setup: together, streams: unused })).toEqual([])
})

test("the templates of options and the account read a record, and they're checked like any template", () => {
  const options = spec().config![1]!.options!
  expect(problemsOf(withOptions({ ...options, value: '{{ response.full_name }}' }))).toEqual([
    {
      path: ['config', 1, 'options', 'value'],
      message:
        '"{{ response.full_name }}" reads "response", which an expression\'s input doesn\'t have here; read ' +
        "config.key, partition.name, record. response is read only in a pagination's token or url, " +
        "a stream's records expression, and a stream's file url",
    },
  ])
  const account = { ...spec().account!, label: '{{ record.login & config.team }}' }
  expect(problemsOf(spec({ account }))).toEqual([
    {
      path: ['account', 'label'],
      message: `"{{ record.login & config.team }}" uses config.team, which isn't in config`,
    },
  ])
})

test('options and the account read a hidden stream, the account a single one', () => {
  const options = spec().config![1]!.options!
  expect(problemsOf(withOptions({ ...options, stream: 'repository' }))).toContainEqual({
    path: ['config', 1, 'options', 'stream'],
    message: `config.repositories: options.stream "repository" isn't a stream in this spec`,
  })
  expect(problemsOf(withOptions({ ...options, stream: 'issue' }))).toContainEqual({
    path: ['config', 1, 'options', 'stream'],
    message: 'config.repositories: options.stream "issue" must be a hidden stream; add hidden: true to it',
  })
  const account = spec().account!
  expect(problemsOf(spec({ account: { ...account, stream: 'accessible_repository' } }))).toContainEqual({
    path: ['account', 'stream'],
    message: 'account.stream "accessible_repository" must have single: true: the account is one record',
  })
  expect(problemsOf(spec({ account: { ...account, stream: 'issue' } }))).toContainEqual({
    path: ['account', 'stream'],
    message: 'account.stream "issue" must be a hidden stream; add hidden: true to it',
  })
})
