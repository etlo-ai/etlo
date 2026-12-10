import type { KeptValueChanges } from '~/lib/engine'
import type { CauseNames } from './value-changes-text'

type KeptWidgetChange = KeptValueChanges['changed'][number]

export function widgetChange(
  title: string,
  {
    dashboard = 'Sales',
    changes = [{ kind: 'order' }],
    widgetType = 'table',
    lowerIsBetter = false,
    ...rest
  }: Partial<Omit<KeptWidgetChange, 'dashboard'>> & {
    dashboard?: string
  } = {},
): KeptWidgetChange {
  const id = (name: string) => name.toLowerCase().replaceAll(' ', '_')
  return {
    dashboard: { id: id(dashboard), title: dashboard },
    widget: { id: id(title), title },
    changes,
    widgetType,
    lowerIsBetter,
    ...rest,
  }
}

export function keptChanges(changes: Partial<KeptValueChanges>): KeptValueChanges {
  return {
    changed: [],
    failingModels: [],
    notListed: 0,
    unchanged: 0,
    stillFailing: 0,
    added: 0,
    removed: 0,
    othersMoved: { widgets: 0, causes: [] },
    ...changes,
  }
}

export const causeNames: CauseNames = {
  sources: new Map([
    ['shopify', 'Shopify'],
    ['hubspot', 'HubSpot'],
  ]),
  dashboards: new Map([['pipeline', 'Pipeline']]),
}
