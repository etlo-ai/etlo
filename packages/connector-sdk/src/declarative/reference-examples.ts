import type { ConnectorSpecInput, HttpConnectorSpecInput } from './spec.ts'

export const PULL_REQUESTS_EXAMPLE_STREAM: ConnectorSpecInput['streams'][number] = {
  name: 'pull_request',
  partition: { type: 'list', name: 'repository', config: 'repositories' },
  path: '/repos/{{ partition.repository }}/pulls',
  params: { state: 'all', per_page: '100', sort: 'updated', direction: 'desc' },
  primaryKey: ['number'],
  schema: {
    type: 'object',
    properties: {
      number: { type: 'integer' },
      id: { type: 'integer' },
      title: { type: 'string' },
      state: { type: 'string' },
      author: { type: ['null', 'string'] },
      merged_at: { type: ['null', 'string'], format: 'date-time' },
      updated_at: { type: 'string', format: 'date-time' },
    },
  },
  fields: { author: 'user.login' },
  pagination: { type: 'link_header' },
  incremental: { cursorField: 'updated_at', order: 'desc', lookbackSeconds: 3600 },
}

export const EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'github',
  name: 'GitHub',
  description: 'Issues, their comments, and pull requests from GitHub repositories.',
  hosts: ['api.github.com'],
  baseUrl: 'https://api.github.com',
  config: [
    { key: 'token', label: 'Personal access token', type: 'secret', required: true },
    {
      key: 'repositories',
      label: 'Repositories',
      type: 'list',
      required: true,
      options: { stream: 'accessible_repository', value: '{{ record.full_name }}' },
    },
  ],
  auth: { type: 'bearer', token: '{{ secrets.token }}' },
  account: { stream: 'viewer', id: '{{ record.id }}', label: '{{ record.login }}' },
  headers: { 'X-GitHub-Api-Version': '2022-11-28' },
  rateLimit: { requestsPerSecond: 1 },
  responseRules: [
    {
      status: [403],
      header: { name: 'X-RateLimit-Remaining', equals: '0' },
      action: 'retry',
      resetHeader: 'X-RateLimit-Reset',
      message: "the token's hourly request limit is used up",
    },
    {
      status: [403],
      header: { name: 'Retry-After' },
      action: 'retry',
      message: "GitHub's secondary rate limit",
    },
  ],
  streams: [
    {
      name: 'viewer',
      hidden: true,
      single: true,
      path: '/user',
      schema: { type: 'object', properties: { id: { type: 'integer' }, login: { type: 'string' } } },
    },
    {
      name: 'accessible_repository',
      hidden: true,
      path: '/user/repos',
      params: { per_page: '100' },
      schema: { type: 'object', properties: { full_name: { type: 'string' } } },
      pagination: { type: 'link_header' },
    },
    {
      name: 'issue',
      partition: { type: 'list', name: 'repository', config: 'repositories' },
      path: '/repos/{{ partition.repository }}/issues',
      params: { state: 'all', per_page: '100', sort: 'updated', direction: 'asc' },
      primaryKey: ['number'],
      schema: {
        type: 'object',
        properties: {
          number: { type: 'integer' },
          title: { type: 'string' },
          author: { type: ['null', 'string'] },
          labels: { type: 'array', singular: 'label', items: { type: 'string' } },
          comments: { type: 'integer' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      fields: { author: 'user.login', labels: 'labels[*].name' },
      pagination: { type: 'link_header' },
      incremental: {
        cursorField: 'updated_at',
        param: 'since',
        format: 'iso',
        lookbackSeconds: 300,
        order: 'asc',
      },
    },
    {
      name: 'issue_comment',
      partition: { type: 'parent', stream: 'issue', values: { issue_number: 'number' } },
      path: '/repos/{{ partition.repository }}/issues/{{ partition.issue_number }}/comments',
      params: { per_page: '100' },
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          issue_number: { type: 'integer' },
          id: { type: 'integer' },
          author: { type: ['null', 'string'] },
          body: { type: ['null', 'string'] },
          created_at: { type: 'string', format: 'date-time' },
        },
      },
      fields: { author: 'user.login' },
      pagination: { type: 'link_header' },
    },
    PULL_REQUESTS_EXAMPLE_STREAM,
  ],
}

export const GRAPHQL_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'linear',
  name: 'Linear',
  description: 'Issues from Linear.',
  hosts: ['api.linear.app'],
  baseUrl: 'https://api.linear.app',
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'header', name: 'Authorization', value: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'issue',
      method: 'POST',
      path: '/graphql',
      body: {
        query:
          'query Issues($after: String, $filter: IssueFilter) { issues(first: 100, after: $after, filter: $filter) ' +
          '{ nodes { id identifier title priority updatedAt state { name } } pageInfo { hasNextPage endCursor } } }',
        variables: {},
      },
      records: 'data.issues.nodes',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          identifier: { type: 'string' },
          title: { type: 'string' },
          priority: { type: 'integer' },
          state: { type: ['null', 'string'] },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
      fields: { state: 'state.name', updated_at: 'updatedAt' },
      pagination: {
        type: 'cursor',
        in: 'body',
        path: 'data.issues.pageInfo.endCursor',
        param: 'variables.after',
        hasMorePath: 'data.issues.pageInfo.hasNextPage',
      },
      incremental: {
        cursorField: 'updated_at',
        in: 'body',
        param: 'variables.filter.updatedAt.gt',
        format: 'iso',
        lookbackSeconds: 60,
      },
    },
  ],
}

export const SEARCH_EXAMPLE_STREAM: ConnectorSpecInput['streams'][number] = {
  name: 'contact',
  method: 'POST',
  path: '/crm/v3/objects/contacts/search',
  body: {
    filterGroups: [{ filters: [{ propertyName: 'lastmodifieddate', operator: 'GTE', value: '0' }] }],
    sorts: [{ propertyName: 'lastmodifieddate', direction: 'ASCENDING' }],
    properties: ['email', 'firstname', 'lastname', 'lastmodifieddate'],
    limit: 100,
  },
  records: 'results',
  primaryKey: ['id'],
  schema: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      email: { type: ['null', 'string'] },
      updated_at: { type: 'string', format: 'date-time' },
    },
  },
  fields: { email: 'properties.email', updated_at: 'updatedAt' },
  pagination: { type: 'cursor', in: 'body', path: 'paging.next.after', param: 'after' },
  incremental: {
    cursorField: 'updated_at',
    in: 'body',
    param: 'filterGroups[0].filters[0].value',
    format: 'unix_ms',
    order: 'asc',
  },
}

interface ReadExample {
  response: unknown
  gives: Record<string, unknown>[]
}

interface RecordsExample extends ReadExample {
  title: string
  records: string
  schema: { type: 'object'; properties: Record<string, unknown> }
}

export const RECORDS_EXAMPLES: Record<'explode' | 'reshape' | 'zip', RecordsExample> = {
  explode: {
    title: 'Explode each item into several records, here one per version of each property in its history',
    records:
      "{{ response.results.($item := $; $each(history, function($versions, $name) { $versions.{ 'id': $item.id, " +
      "'property': $name, 'value': value, 'at': timestamp } }).$) }}",
    schema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        property: { type: 'string' },
        value: { type: ['null', 'string'] },
        at: { type: 'string' },
      },
    },
    response: {
      results: [
        {
          id: '7',
          history: {
            stage: [
              { value: 'won', timestamp: '2026-01-02T00:00:00Z' },
              { value: 'open', timestamp: '2026-01-01T00:00:00Z' },
            ],
            owner: [{ value: 'ana', timestamp: '2026-01-01T00:00:00Z' }],
          },
        },
      ],
    },
    gives: [
      { id: '7', property: 'stage', value: 'won', at: '2026-01-02T00:00:00Z' },
      { id: '7', property: 'stage', value: 'open', at: '2026-01-01T00:00:00Z' },
      { id: '7', property: 'owner', value: 'ana', at: '2026-01-01T00:00:00Z' },
    ],
  },
  reshape: {
    title: 'Reshape each record, here every "-" among its metrics becoming null',
    records:
      "{{ response.data.list.$merge([$, { 'metrics': $merge($each(metrics, function($v, $k) { { $k: $v = '-' ? null : $v } })) }]) }}",
    schema: { type: 'object', properties: { id: { type: 'string' }, metrics: { type: 'object' } } },
    response: { data: { list: [{ id: 'a1', metrics: { clicks: '12', ctr: '-' } }] } },
    gives: [{ id: 'a1', metrics: { clicks: '12', ctr: null } }],
  },
  zip: {
    title: 'Zip parallel lists into records, here a list of days and the series of values that goes with it',
    records:
      "{{ ($values := response.data.series[0]; $map(response.data.days, function($day, $i) { { 'day': $day, " +
      "'sessions': $values[$i] } })) }}",
    schema: { type: 'object', properties: { day: { type: 'string' }, sessions: { type: 'integer' } } },
    response: { data: { days: ['2026-10-01', '2026-10-02'], series: [[120, 95]] } },
    gives: [
      { day: '2026-10-01', sessions: 120 },
      { day: '2026-10-02', sessions: 95 },
    ],
  },
}

export const COLUMNAR_EXAMPLE = {
  stream: {
    records: 'rows',
    columnar: {
      names: ['dimensionHeaders[*].name', 'metricHeaders[*].name'],
      cells: ['dimensionValues', 'metricValues'],
      value: 'value',
    },
    schema: {
      type: 'object',
      properties: { date: { type: 'string' }, activeUsers: { type: 'string' } },
    },
  },
  response: {
    dimensionHeaders: [{ name: 'date' }],
    metricHeaders: [{ name: 'activeUsers' }],
    rows: [{ dimensionValues: [{ value: '20261001' }], metricValues: [{ value: '12' }] }],
  },
  gives: [{ date: '20261001', activeUsers: '12' }],
} satisfies ReadExample & { stream: Partial<ConnectorSpecInput['streams'][number]> }

export const FILE_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'card_catalog',
  name: 'Card catalog',
  hosts: ['api.example.com', 'files.example.com'],
  baseUrl: 'https://api.example.com',
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'card',
      path: '/bulk-data/cards',
      file: { format: 'jsonl', url: '{{ response.download_uri }}' },
      primaryKey: ['id'],
      fullRefreshReason: 'The bulk file holds every card and has no filter, so each sync reads it whole.',
      fields: { set_code: 'set.code' },
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          set_code: { type: 'string' },
          released_at: { type: 'string', format: 'date' },
        },
      },
    },
    {
      name: 'price_shard',
      path: '/bulk-data/prices',
      file: {
        format: 'csv',
        urls: '{{ response.files }}',
        entry: '*.tsv',
        delimiter: '\t',
        skipRows: 1,
        nullValues: ['', '--'],
      },
      primaryKey: ['card_id', 'day'],
      schema: {
        type: 'object',
        properties: {
          card_id: { type: 'string' },
          day: { type: 'string', format: 'date' },
          price_usd: { type: ['null', 'number'] },
        },
      },
    },
  ],
}

export const EXPORT_EXAMPLE_SPEC: HttpConnectorSpecInput = {
  id: 'commerce_reports',
  name: 'Commerce reports',
  hosts: ['api.example.com', 'downloads.example.com'],
  baseUrl: 'https://api.example.com',
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  streams: [
    {
      name: 'ad_metric',
      export: {
        create: {
          path: '/v1/reports',
          body: { start: '{{ window.start }}', end: '{{ window.end }}' },
        },
        poll: { path: '/v1/reports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        empty: 'NO_DATA',
        failed: 'FAILED',
        error: 'error.message',
        jobId: 'id',
        interval: 'PT5S',
        maxInterval: 'PT30S',
        timeout: 'PT45M',
        ttl: 'PT6H',
      },
      file: {
        format: 'csv',
        urls: '{{ export.downloadUrls }}',
        entry: '*.csv',
        nullValues: ['', '--'],
      },
      primaryKey: ['campaign_id', 'day'],
      incremental: { cursorField: 'day', step: 'P7D', start: "{{ $millis() - $duration('P90D') }}" },
      schema: {
        type: 'object',
        properties: {
          campaign_id: { type: 'string' },
          day: { type: 'string', format: 'date-time' },
          impressions: { type: 'integer' },
          spend: { type: 'number' },
        },
      },
    },
    {
      name: 'order_report',
      export: {
        create: { path: '/v1/reports/orders' },
        poll: { path: '/v1/reports/orders/{{ job.reportId }}' },
        status: 'processingStatus',
        done: 'DONE',
        empty: 'DONE_NO_DATA',
        emptyOnMissingUrl: true,
        failed: ['FATAL', 'CANCELLED'],
        error: 'failureReason',
        jobId: 'reportId',
      },
      path: '/v1/documents/{{ export.reportDocumentId }}',
      file: {
        format: 'xml',
        url: '{{ response.url }}',
        recordPath: 'Orders.Order',
        forceArrays: ['Item'],
      },
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          total: { type: 'number' },
        },
      },
    },
    {
      name: 'query_row',
      export: {
        create: { path: '/v1/queries', body: { report: 'summary' } },
        poll: { path: '/v1/queries/{{ job.queryId }}' },
        status: 'state',
        done: 'SUCCEEDED',
        failed: 'FAILED',
        jobId: 'queryId',
      },
      path: '/v1/queries/{{ export.queryId }}/results',
      records: 'rows',
      pagination: { type: 'cursor', path: 'nextToken', param: 'nextToken' },
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          revenue: { type: 'number' },
        },
      },
    },
  ],
}

const REPORT_ROW_SCRIPT = `export default async function* read({ request, file, wait, window }) {
  let report
  try {
    report = (await request('POST', '/v1/reports', { body: { from: window.start, to: window.end } })).body
  } catch (error) {
    if (error.status !== 425) throw error
    const duplicateId = JSON.parse(error.body).existingReportId
    report = (await request('GET', '/v1/reports/' + duplicateId)).body
  }
  while (report.status !== 'done') {
    if (report.status === 'failed') throw new Error('report ' + report.id + ' failed: ' + report.error)
    await wait(10000)
    report = (await request('GET', '/v1/reports/' + report.id)).body
  }
  yield* file(report.download_url, { format: 'csv', nullValues: ['', '--'] })
}`

export const STREAM_SCRIPT_EXAMPLE: { spec: HttpConnectorSpecInput; script: string } = {
  spec: {
    id: 'ad_reports',
    name: 'Ad reports',
    hosts: ['api.example.com', 'downloads.example.com'],
    baseUrl: 'https://api.example.com',
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    streams: [
      {
        name: 'report_row',
        script: 'report_row.js',
        posts: [
          {
            path: '/v1/reports',
            reads:
              "Starts a report of a window's ad spend, which the API deletes after a day; changes nothing",
          },
        ],
        primaryKey: ['campaign_id', 'date'],
        incremental: { cursorField: 'date', step: 'P7D', start: "{{ $millis() - $duration('P90D') }}" },
        schema: {
          type: 'object',
          properties: {
            campaign_id: { type: 'string' },
            date: { type: 'string', format: 'date-time' },
            impressions: { type: 'integer' },
            spend: { type: 'number' },
          },
        },
      },
    ],
  },
  script: REPORT_ROW_SCRIPT,
}

export const PAGE_EXTRACTION_EXAMPLE_SPEC: ConnectorSpecInput = {
  id: 'supplier_portal',
  name: 'Supplier portal',
  transport: 'browser',
  browser: { startPage: 'https://portal.example.com/' },
  hosts: ['portal.example.com'],
  baseUrl: 'https://portal.example.com',
  streams: [
    {
      name: 'order',
      path: '/orders',
      primaryKey: ['id'],
      required: ['total'],
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          placed_on: { type: 'string', format: 'date' },
          total: { type: 'number' },
        },
      },
      computed: { total: "{{ $number($replace(record.total, /[^0-9.]/, '')) }}" },
      page: {
        waitFor: 'table.orders',
        items: 'table.orders tbody tr',
        fields: { id: { attribute: 'data-order-id' }, placed_on: 'td.date', total: 'td.amount' },
        next: 'a.next-page',
      },
    },
    {
      name: 'order_detail',
      path: '/orders/{{ partition.order_id }}',
      primaryKey: [],
      schema: { type: 'object', properties: { carrier: { type: 'string' }, status: { type: 'string' } } },
      partition: { type: 'parent', stream: 'order', values: { order_id: 'id' } },
      page: { items: 'section.order', fields: { carrier: 'dd.carrier', status: '.status-badge' } },
    },
  ],
}
