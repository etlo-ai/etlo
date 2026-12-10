import type { ConnectorSummary } from '~/lib/engine'

export type Category = NonNullable<ConnectorSummary['category']>

export const CATEGORY_LABELS: Record<Category, string> = {
  crm: 'CRM',
  billing: 'Billing',
  support: 'Support',
  marketing: 'Marketing',
  product_analytics: 'Product analytics',
  finance: 'Finance',
  hr: 'HR',
  developer_tools: 'Developer tools',
  open_data: 'Open datasets',
  other: 'Other',
}

export function inputType(field: ConnectorSummary['configFields'][number]) {
  if (field.type === 'secret') return 'password'
  if (field.type === 'number') return 'number'
  return 'text'
}

export function iconSrc(svg: string | null) {
  if (!svg) return undefined
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
