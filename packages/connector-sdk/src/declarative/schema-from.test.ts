import { describe, expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpecInput, type HttpConnectorSpecInput } from './interpreter.ts'

function metadataSpec(overrides: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'crm',
    name: 'CRM',
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
      { key: 'token', label: 'Token', type: 'secret', required: true },
      { key: 'metrics', label: 'Metrics', type: 'list' },
    ],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: [
      {
        name: 'contact_property',
        hidden: true,
        path: '/properties/contacts',
        records: 'results',
        schema: {
          type: 'object',
          properties: { name: { type: 'string' }, type: { type: 'string' } },
        },
      },
      {
        name: 'contact',
        path: '/objects/contacts',
        params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
        records: 'results',
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', param: 'since' },
        schema: { type: 'object', properties: {} },
        schemaFrom: {
          stream: 'contact_property',
          name: '{{ record.name }}',
          path: 'properties.{{ record.name }}',
          type: '{{ record.type }}',
          typeMap: {
            datetime: 'date-time',
            number: { type: 'number' },
            enumeration: 'string',
          },
          defaultType: 'string',
          description: '{{ record.label }}',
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

describe('schemaFrom static validation', () => {
  test('accepts schemaFrom backed by a hidden metadata stream with empty schema.properties and deferred key/cursor/fields checks', () => {
    const spec = metadataSpec()
    const contact = spec.streams[1]!
    const parsed = parseConnectorSpec({
      ...spec,
      streams: [
        spec.streams[0]!,
        {
          ...contact,
          fields: { custom_id: 'properties.custom_id' },
          computed: { label: '{{ record.properties.custom_id }}' },
        },
      ],
    })
    expect('problems' in parsed ? parsed.problems : []).toEqual([])
  })

  test('accepts schemaFrom backed by a config list expression without an HTTP metadata stream', () => {
    const parsed = parseConnectorSpec({
      id: 'analytics',
      name: 'Analytics',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      config: [{ key: 'metrics', label: 'Metrics', type: 'list', required: true }],
      streams: [
        {
          name: 'report',
          path: '/report',
          params: { metrics: "{{ $join(discovered.fields.source, ',') }}" },
          schema: { type: 'object', properties: {} },
          schemaFrom: {
            from: '{{ config.metrics }}',
            name: '{{ record }}',
            type: 'number',
          },
        },
      ],
    })
    expect('problems' in parsed ? parsed.problems : []).toEqual([])
    if (!('spec' in parsed)) return
    expect(parsed.facts.configKeys.has('metrics')).toBe(true)
  })

  test('refuses schemaFrom on browser transport and on hidden streams', () => {
    const browser = problemsOf({
      id: 'site',
      name: 'Site',
      transport: 'browser',
      hosts: ['example.com'],
      baseUrl: 'https://example.com',
      browser: { startPage: 'https://example.com' },
      streams: [
        {
          name: 'fields',
          hidden: true,
          path: '/fields',
          schema: { type: 'object', properties: { name: { type: 'string' } } },
        },
        {
          name: 'item',
          path: '/items',
          schema: { type: 'object', properties: {} },
          schemaFrom: { stream: 'fields', name: '{{ record.name }}' },
        },
      ],
    })
    expect(browser).toContainEqual({
      path: ['streams', 1, 'schemaFrom'],
      message: expect.stringContaining('transport "http"'),
    })

    const onHidden = problemsOf({
      ...metadataSpec(),
      streams: [
        {
          name: 'meta',
          hidden: true,
          path: '/meta',
          schema: { type: 'object', properties: {} },
          schemaFrom: { from: '{{ config.metrics }}', name: '{{ record }}' },
        },
        {
          name: 'item',
          path: '/items',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(onHidden).toContainEqual({
      path: ['streams', 0, 'schemaFrom'],
      message: expect.stringContaining('hidden stream'),
    })
  })

  test('requires exactly one of stream or from, validates hidden metadata stream, and rejects partition with from', () => {
    const base = metadataSpec()
    const contact = base.streams[1]!

    expect(
      problemsOf({
        ...base,
        streams: [base.streams[0]!, { ...contact, schemaFrom: { name: '{{ record.name }}' } }],
      }),
    ).toContainEqual({
      path: ['streams', 1, 'schemaFrom'],
      message: expect.stringContaining('stream'),
    })

    expect(
      problemsOf({
        ...base,
        streams: [
          base.streams[0]!,
          {
            ...contact,
            schemaFrom: {
              stream: 'contact_property',
              from: '{{ config.metrics }}',
              name: '{{ record.name }}',
            },
          },
        ],
      }),
    ).toContainEqual({
      path: ['streams', 1, 'schemaFrom'],
      message: expect.stringContaining('not both'),
    })

    expect(
      problemsOf({
        ...base,
        streams: [{ ...base.streams[0]!, hidden: false }, contact],
      }),
    ).toContainEqual({
      path: ['streams', 1, 'schemaFrom', 'stream'],
      message: expect.stringContaining('hidden stream'),
    })

    expect(
      problemsOf({
        ...base,
        streams: [
          {
            ...contact,
            schemaFrom: {
              from: '{{ config.metrics }}',
              partition: { object: 'contacts' },
              name: '{{ record }}',
            },
          },
        ],
      }),
    ).toContainEqual({
      path: ['streams', 0, 'schemaFrom', 'partition'],
      message: expect.stringContaining('stream'),
    })
  })

  test('refuses secrets and whole-input reads in schemaFrom expressions', () => {
    const base = metadataSpec()
    const contact = base.streams[1]!

    const inFrom = problemsOf({
      ...base,
      streams: [
        {
          ...contact,
          schemaFrom: { from: '{{ [secrets.token] }}', name: '{{ record }}' },
        },
      ],
    })
    expect(inFrom).toContainEqual({
      path: ['streams', 0, 'schemaFrom', 'from'],
      message: expect.stringContaining('reads secrets'),
    })

    const inName = problemsOf({
      ...base,
      streams: [
        base.streams[0]!,
        {
          ...contact,
          schemaFrom: { stream: 'contact_property', name: '{{ secrets.token }}' },
        },
      ],
    })
    expect(inName).toContainEqual({
      path: ['streams', 1, 'schemaFrom', 'name'],
      message: expect.stringContaining('reads secrets'),
    })

    const wholeInput = problemsOf({
      ...base,
      streams: [
        base.streams[0]!,
        {
          ...contact,
          schemaFrom: { stream: 'contact_property', name: '{{ $string($$) }}' },
        },
      ],
    })
    expect(wholeInput).toContainEqual({
      path: ['streams', 1, 'schemaFrom', 'name'],
      message: expect.stringContaining('reads the whole input'),
    })
  })

  test('refuses discovered scope on streams without schemaFrom', () => {
    const found = problemsOf({
      id: 'plain',
      name: 'Plain',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      streams: [
        {
          name: 'item',
          path: '/items',
          params: { fields: "{{ $join(discovered.fields.source, ',') }}" },
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(found).toContainEqual({
      path: ['streams', 0, 'params', 'fields'],
      message: expect.stringContaining('needs schemaFrom'),
    })
  })
})
