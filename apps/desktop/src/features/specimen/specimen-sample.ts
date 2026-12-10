type SampleTone = 'ok' | 'idle' | 'info' | 'warning' | 'error'

export interface SampleStatus {
  readonly tone: SampleTone
  readonly label: string
  readonly pending: boolean
}

interface SampleChildTable {
  readonly name: string
  readonly rows: number
}

export interface SampleTable {
  readonly name: string
  readonly rows: number
  readonly updated: string
  readonly childTables: readonly SampleChildTable[]
}

export interface SampleSource {
  readonly id: string
  readonly name: string
  readonly schedule: string
  readonly status: SampleStatus
  readonly reading: string | null
  readonly tables: readonly SampleTable[]
}

export const SAMPLE_SOURCES: readonly SampleSource[] = [
  {
    id: 'stripe',
    name: 'Stripe',
    schedule: 'Every 15 minutes',
    status: { tone: 'info', label: 'Syncing', pending: true },
    reading: 'stripe.invoices',
    tables: [
      {
        name: 'stripe.invoices',
        rows: 31_904,
        updated: '15m ago',
        childTables: [{ name: 'stripe.invoices__lines', rows: 96_201 }],
      },
      { name: 'stripe.customers', rows: 4_812, updated: '1m ago', childTables: [] },
    ],
  },
  {
    id: 'hubspot',
    name: 'HubSpot CRM',
    schedule: 'Every hour',
    status: { tone: 'ok', label: '5m ago', pending: false },
    reading: null,
    tables: [
      {
        name: 'hubspot.deals',
        rows: 7_350,
        updated: '5m ago',
        childTables: [
          { name: 'hubspot.deals__line_items', rows: 18_204 },
          { name: 'hubspot.deals__stage_history', rows: 22_911 },
        ],
      },
      { name: 'hubspot.contacts', rows: 12_480, updated: '5m ago', childTables: [] },
      { name: 'hubspot.companies', rows: 3_120, updated: '5m ago', childTables: [] },
    ],
  },
  {
    id: 'postgres',
    name: 'Production Postgres',
    schedule: 'Every day',
    status: { tone: 'warning', label: 'Behind', pending: false },
    reading: null,
    tables: [
      { name: 'postgres.accounts', rows: 1_204, updated: '2d ago', childTables: [] },
      { name: 'postgres.events', rows: 1_203_128, updated: '2d ago', childTables: [] },
    ],
  },
  {
    id: 'linear',
    name: 'Linear',
    schedule: 'Manual sync',
    status: { tone: 'error', label: 'Failed', pending: false },
    reading: null,
    tables: [{ name: 'linear.issues', rows: 7_350, updated: '3d ago', childTables: [] }],
  },
]

export interface SampleModel {
  readonly name: string
  readonly status: SampleStatus
  readonly built: string
}

export const SAMPLE_MODELS: readonly SampleModel[] = [
  { name: 'models.deals', status: { tone: 'ok', label: 'Passing', pending: false }, built: 'built 5m ago' },
  {
    name: 'models.accounts',
    status: { tone: 'ok', label: 'Passing', pending: false },
    built: 'built 5m ago',
  },
  {
    name: 'models.churn',
    status: { tone: 'warning', label: 'Stale', pending: false },
    built: 'built 2d ago',
  },
  { name: 'models.pipeline', status: { tone: 'error', label: 'Failed', pending: false }, built: '' },
]

export interface SampleMetric {
  readonly id: string
  readonly label: string
  readonly category: 'Revenue' | 'Pipeline'
  readonly value: number
  readonly format: 'currency' | 'number' | 'percent'
  readonly changePercent: number
}

export const SAMPLE_METRICS: readonly SampleMetric[] = [
  {
    id: 'mrr',
    label: 'Monthly revenue',
    category: 'Revenue',
    value: 184_300,
    format: 'currency',
    changePercent: 6.2,
  },
  {
    id: 'arpa',
    label: 'Revenue per account',
    category: 'Revenue',
    value: 412,
    format: 'currency',
    changePercent: 1.4,
  },
  { id: 'churn', label: 'Churn', category: 'Revenue', value: 0.021, format: 'percent', changePercent: -0.3 },
  { id: 'deals', label: 'Open deals', category: 'Pipeline', value: 128, format: 'number', changePercent: 9 },
  { id: 'win', label: 'Win rate', category: 'Pipeline', value: 0.31, format: 'percent', changePercent: 2.1 },
  {
    id: 'cycle',
    label: 'Days to close',
    category: 'Pipeline',
    value: 37,
    format: 'number',
    changePercent: -4,
  },
]

export interface SampleChange {
  readonly id: string
  readonly title: string
  readonly author: string
  readonly ago: string
  readonly kind: 'dashboard' | 'model'
  readonly files: readonly { path: string; added: number; removed: number }[]
}

export const SAMPLE_CHANGES: readonly SampleChange[] = [
  {
    id: 'a41c9e2',
    title: 'Add win rate to the sales overview',
    author: 'Agent',
    ago: '5m ago',
    kind: 'dashboard',
    files: [{ path: 'dashboards/sales.yml', added: 14, removed: 2 }],
  },
  {
    id: '7be02d1',
    title: 'Rename deal stage column',
    author: 'You',
    ago: '2h ago',
    kind: 'model',
    files: [
      { path: 'models/deals.sql', added: 3, removed: 3 },
      { path: 'dashboards/sales.yml', added: 1, removed: 1 },
    ],
  },
  {
    id: '19fd3c7',
    title: 'New model: accounts',
    author: 'Agent',
    ago: '1d ago',
    kind: 'model',
    files: [{ path: 'models/accounts.sql', added: 22, removed: 0 }],
  },
]

export const SAMPLE_COLLECTIONS = [
  { name: 'raw.hubspot.deals', rows: 7_350 },
  { name: 'raw.hubspot.contacts', rows: 12_480 },
  { name: 'raw.stripe.invoices', rows: 31_904 },
] as const
