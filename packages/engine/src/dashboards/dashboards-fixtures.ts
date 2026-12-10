import type { WidgetDef } from '../shared/types.ts'

export const w = (id: string, type: WidgetDef['type'], extra: Partial<WidgetDef> = {}): WidgetDef => ({
  id,
  title: id,
  type,
  sql: 'select 1 as value',
  ...extra,
})
