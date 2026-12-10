import type { HttpConnectorSpecInput } from './spec.ts'

export const DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'crm_custom_props',
  name: 'CRM Custom Properties',
  description: 'Contacts with account-specific custom properties discovered at sync time.',
  category: 'crm',
  setup: { steps: [{ title: 'Create an API token', fields: ['token'] }] },
  hosts: ['api.crm.example.com'],
  baseUrl: 'https://api.crm.example.com',
  config: [{ key: 'token', label: 'API token', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  streams: [
    {
      name: 'contact_property',
      hidden: true,
      path: '/v3/properties/contacts',
      records: 'results',
      schema: {
        type: 'object',
        properties: { name: { type: 'string' }, type: { type: 'string' }, label: { type: 'string' } },
      },
    },
    {
      name: 'contact',
      path: '/v3/objects/contacts',
      params: { properties: "{{ $join(discovered.fields.source, ',') }}" },
      records: 'results',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      fields: { updated_at: 'updatedAt' },
      schemaFrom: {
        stream: 'contact_property',
        name: '{{ record.name }}',
        path: 'properties.{{ record.name }}',
        type: '{{ record.type }}',
        typeMap: { datetime: 'date-time', date: 'date', number: 'number', enumeration: 'string' },
        defaultType: 'string',
        description: '{{ record.label }}',
      },
      incremental: { cursorField: 'updated_at', param: 'updatedAfter', order: 'asc' },
      schemaDrift: 'drop',
    },
  ],
}

export const SCHEMA_EVOLVE_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'event_stream',
  name: 'Event Stream',
  description: 'Schemaless product events whose columns evolve automatically from incoming records.',
  category: 'product_analytics',
  setup: { steps: [{ title: 'Create an API key', fields: ['api_key'] }] },
  hosts: ['events.example.com'],
  baseUrl: 'https://events.example.com',
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'event',
      path: '/v1/events',
      records: 'events',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          occurred_at: { type: 'string', format: 'date-time' },
        },
      },
      incremental: { cursorField: 'occurred_at', param: 'since', order: 'asc' },
      schemaDrift: 'evolve',
    },
  ],
}

export const REPORT_BUILDER_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'ad_insights',
  name: 'Ad Insights',
  description: 'Standard campaign performance plus user-defined custom reports.',
  category: 'marketing',
  setup: {
    steps: [
      { title: 'Create an API token', fields: ['token'] },
      { title: 'Optionally add custom reports', fields: ['custom_reports'] },
    ],
  },
  hosts: ['ads.example.com'],
  baseUrl: 'https://ads.example.com',
  config: [
    { key: 'token', label: 'API token', type: 'secret', required: true },
    {
      key: 'custom_reports',
      label: 'Custom reports',
      type: 'structured_list',
      itemLabel: 'Custom report',
      description: 'Optional extra reports built from your chosen dimensions and metrics.',
      fields: [
        {
          key: 'name',
          label: 'Report name',
          type: 'string',
          required: true,
          unique: true,
          placeholder: 'spend_by_country',
        },
        {
          key: 'level',
          label: 'Level',
          type: 'string',
          required: true,
          options: {
            values: [
              { value: 'campaign', label: 'Campaign' },
              { value: 'ad_set', label: 'Ad set' },
            ],
          },
        },
        {
          key: 'dimensions',
          label: 'Dimensions',
          type: 'list',
          required: true,
          options: {
            values: [{ value: 'date', label: 'Date' }],
            stream: 'available_dimension',
            value: '{{ record.id }}',
            label: '{{ record.label }}',
          },
        },
        {
          key: 'metrics',
          label: 'Metrics',
          type: 'list',
          required: true,
          options: { stream: 'available_metric', value: '{{ record.id }}', label: '{{ record.label }}' },
        },
      ],
    },
  ],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  streams: [
    {
      name: 'available_dimension',
      hidden: true,
      path: '/v1/metadata/dimensions',
      records: 'items',
      schema: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } } },
    },
    {
      name: 'available_metric',
      hidden: true,
      path: '/v1/metadata/metrics',
      records: 'items',
      schema: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' } } },
    },
    {
      name: 'campaign_daily',
      path: '/v1/reports/campaign_daily',
      records: 'rows',
      primaryKey: ['campaign_id', 'date'],
      schema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'string' },
          date: { type: 'string', format: 'date' },
          impressions: { type: 'integer' },
          spend: { type: 'number' },
        },
      },
      fullRefreshReason: 'Standard preset report returns the rolling reporting window in full.',
      schemaDrift: 'drop',
    },
  ],
  streamTemplates: [
    {
      id: 'custom_report',
      from: { type: 'config', key: 'custom_reports' },
      name: '{{ item.name }}',
      sourceId: '{{ item.name }}',
      path: '/v1/reports/{{ item.level }}',
      method: 'POST',
      body: { dimensions: '{{ item.dimensions }}', metrics: '{{ item.metrics }}' },
      records: 'rows',
      schema: { type: 'object', properties: {} },
      schemaFrom: {
        from: '{{ $append(item.dimensions, item.metrics) }}',
        name: '{{ record }}',
        type: "{{ record in item.metrics ? 'number' : (record = 'date' ? 'date' : 'string') }}",
      },
      fullRefreshReason: 'Custom report dimensions are chosen by the user and refreshed in full.',
      schemaDrift: 'drop',
    },
  ],
}
