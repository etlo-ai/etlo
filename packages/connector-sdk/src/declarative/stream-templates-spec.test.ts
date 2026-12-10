import { describe, expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput, type HttpConnectorSpecInput } from './interpreter.ts'

function endpointTemplateSpec(overrides: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'crm',
    name: 'CRM',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'object_schema',
        hidden: true,
        path: '/schemas',
        records: 'results',
        schema: {
          type: 'object',
          properties: { objectTypeId: { type: 'string' }, name: { type: 'string' } },
        },
      },
      {
        name: 'object_property',
        hidden: true,
        path: '/properties/{{ partition.object_type }}',
        records: 'results',
        schema: {
          type: 'object',
          properties: { name: { type: 'string' }, type: { type: 'string' } },
        },
      },
    ],
    streamTemplates: [
      {
        id: 'custom_object',
        from: { type: 'stream', stream: 'object_schema' },
        defaultSelected: true,
        name: '{{ item.name }}',
        sourceId: '{{ item.objectTypeId }}',
        path: '/objects/{{ item.objectTypeId }}',
        params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
        records: 'results',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        schemaFrom: {
          stream: 'object_property',
          partition: { object_type: '{{ item.objectTypeId }}' },
          name: '{{ record.name }}',
          path: 'properties.{{ record.name }}',
          type: '{{ record.type }}',
        },
      },
    ],
    ...overrides,
  }
}

function configTemplateSpec(overrides: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'ads',
    name: 'Ads',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [
          { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
          { key: 'level', label: 'Level', type: 'string', required: true },
          { key: 'dimensions', label: 'Dimensions', type: 'list', required: true },
          { key: 'metrics', label: 'Metrics', type: 'list', required: true },
        ],
      },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [],
    streamTemplates: [
      {
        id: 'custom_report',
        from: { type: 'config', key: 'custom_reports' },
        name: '{{ item.name }}',
        sourceId: '{{ item.name }}',
        path: '/reports/{{ item.level }}',
        method: 'POST',
        body: {
          level: '{{ item.level }}',
          dimensions: '{{ item.dimensions }}',
          metrics: '{{ item.metrics }}',
        },
        records: 'rows',
        schema: { type: 'object', properties: {} },
        schemaFrom: {
          from: '{{ $append(item.dimensions, item.metrics) }}',
          name: '{{ record }}',
          type: "{{ record in item.metrics ? 'number' : 'string' }}",
        },
      },
    ],
    ...overrides,
  }
}

function problemsOf(input: unknown) {
  const parsed = parseConnectorSpec(input)
  return 'problems' in parsed ? parsed.problems : []
}

describe('streamTemplates static validation', () => {
  test('accepts stream-fed templates with only hidden discovery streams and template schemaFrom partition', () => {
    const parsed = parseConnectorSpec(endpointTemplateSpec())
    expect('problems' in parsed ? parsed.problems : []).toEqual([])
  })

  test('accepts config-fed templates with streams: [] and defaults defaultSelected to true', () => {
    const parsed = parseConnectorSpec(configTemplateSpec())
    expect('problems' in parsed ? parsed.problems : []).toEqual([])
    if (!('spec' in parsed)) return
    expect(parsed.spec.streams).toEqual([])
    expect(parsed.spec.streamTemplates).toHaveLength(1)
    expect(parsed.facts.configKeys.has('custom_reports')).toBe(true)
  })

  test('refuses empty streams when streamTemplates is empty', () => {
    const problems = problemsOf({
      id: 'empty',
      name: 'Empty',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      streams: [],
    })
    expect(problems).toContainEqual(expect.objectContaining({ path: ['streams'] }))
  })

  test('requires unique template ids and explicit defaultSelected on stream-fed templates', () => {
    const base = endpointTemplateSpec()
    const [template] = base.streamTemplates!
    const dup = problemsOf({
      ...base,
      streamTemplates: [template!, template!],
    })
    expect(dup).toContainEqual({
      path: ['streamTemplates', 1, 'id'],
      message: expect.stringContaining('Duplicate stream template "custom_object"'),
    })

    const { defaultSelected: _omitted, ...noDefault } = template!
    const missingDefault = problemsOf({
      ...base,
      streamTemplates: [noDefault],
    })
    expect(missingDefault).toContainEqual({
      path: ['streamTemplates', 0, 'defaultSelected'],
      message: expect.stringContaining('defaultSelected'),
    })
  })

  test('validates from.stream is hidden and from.key is a structured_list setting', () => {
    const base = endpointTemplateSpec()
    const notHidden = problemsOf({
      ...base,
      streams: [{ ...base.streams[0]!, hidden: false }, base.streams[1]!],
    })
    expect(notHidden).toContainEqual({
      path: ['streamTemplates', 0, 'from', 'stream'],
      message: expect.stringContaining('hidden stream'),
    })

    const missingStream = problemsOf({
      ...base,
      streamTemplates: [{ ...base.streamTemplates![0]!, from: { type: 'stream', stream: 'missing' } }],
    })
    expect(missingStream).toContainEqual({
      path: ['streamTemplates', 0, 'from', 'stream'],
      message: expect.stringContaining('missing'),
    })

    const wrongConfig = problemsOf({
      ...configTemplateSpec(),
      config: [
        { key: 'token', label: 'Token', type: 'secret', required: true },
        { key: 'custom_reports', label: 'Custom reports', type: 'list' },
      ],
    })
    expect(wrongConfig).toContainEqual({
      path: ['streamTemplates', 0, 'from', 'key'],
      message: expect.stringContaining('structured_list'),
    })

    const missingConfig = problemsOf({
      ...configTemplateSpec(),
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    })
    expect(missingConfig).toContainEqual({
      path: ['streamTemplates', 0, 'from', 'key'],
      message: expect.stringContaining('custom_reports'),
    })
  })

  test('refuses streamTemplates on browser transport', () => {
    const found = problemsOf({
      id: 'site',
      name: 'Site',
      transport: 'browser',
      hosts: ['example.com'],
      baseUrl: 'https://example.com',
      browser: { startPage: 'https://example.com' },
      streams: [
        {
          name: 'tabs',
          hidden: true,
          path: '/tabs',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'tabs' },
          defaultSelected: false,
          name: '{{ item.name }}',
          sourceId: '{{ item.id }}',
          path: '/tabs/{{ item.id }}',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(found).toContainEqual({
      path: ['streamTemplates'],
      message: expect.stringContaining('transport "http"'),
    })
  })

  test('refuses secrets and whole-input reads in template expressions, and refuses item in static streams', () => {
    const base = configTemplateSpec()
    const [template] = base.streamTemplates!

    expect(
      problemsOf({
        ...base,
        streamTemplates: [{ ...template!, name: '{{ secrets.token }}' }],
      }),
    ).toContainEqual({
      path: ['streamTemplates', 0, 'name'],
      message: expect.stringContaining('reads secrets'),
    })

    expect(
      problemsOf({
        ...base,
        streamTemplates: [{ ...template!, sourceId: '{{ secrets.token }}' }],
      }),
    ).toContainEqual({
      path: ['streamTemplates', 0, 'sourceId'],
      message: expect.stringContaining('reads secrets'),
    })

    expect(
      problemsOf({
        ...base,
        streamTemplates: [{ ...template!, path: '/reports/{{ secrets.token }}' }],
      }),
    ).toContainEqual({
      path: ['streamTemplates', 0, 'path'],
      message: expect.stringContaining('reads secrets'),
    })

    expect(
      problemsOf({
        ...base,
        streamTemplates: [{ ...template!, name: '{{ $string($$) }}' }],
      }),
    ).toContainEqual({
      path: ['streamTemplates', 0, 'name'],
      message: expect.stringContaining('reads the whole input'),
    })

    const itemInStatic = problemsOf({
      id: 'plain',
      name: 'Plain',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      streams: [
        {
          name: 'order',
          path: '/orders/{{ item.id }}',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(itemInStatic).toContainEqual({
      path: ['streams', 0, 'path'],
      message: expect.stringContaining('reads "item"'),
    })
  })
})
