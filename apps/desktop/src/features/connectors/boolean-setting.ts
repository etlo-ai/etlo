import type { ConfigField } from './setup-progress'

export function booleanValue(field: Pick<ConfigField, 'default'>, typed: string | undefined) {
  if (typed === undefined) return field.default ?? false
  return storedBoolean(typed)
}

export function storedBoolean(value: unknown) {
  return value === true || value === 'true'
}
