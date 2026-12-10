import { z } from 'zod'
import { connectorSpecSchema } from './spec.ts'

type Json = Record<string, unknown>

export type Schema = Json & {
  description?: string
  properties?: Record<string, Schema>
  required?: string[]
  oneOf?: Schema[]
  anyOf?: Schema[]
  $ref?: string
}

export function connectorSpecJsonSchema(): Schema {
  return z.toJSONSchema(connectorSpecSchema, { io: 'input' }) as Schema
}

const refName = (ref: string) => ref.replace('#/$defs/', '')

function arrayTypeName(schema: Schema): string {
  const item = typeName((schema.items as Schema | undefined) ?? {})
  return item.includes(' | ') ? `(${item})[]` : `${item}[]`
}

function recordMapTypeName(schema: Schema): string | undefined {
  if (schema.type !== 'object' || !schema.additionalProperties || schema.properties) return undefined
  return `{ [name]: ${typeName(schema.additionalProperties as Schema)} }`
}

function typeName(schema: Schema): string {
  if (schema.$ref) return refName(schema.$ref)
  if (schema.const !== undefined) return JSON.stringify(schema.const)
  if (Array.isArray(schema.enum)) return schema.enum.map((v) => JSON.stringify(v)).join(' | ')
  const variants = schema.oneOf ?? schema.anyOf
  if (variants) return variants.map(typeName).join(' | ')
  if (schema.type === 'array') return arrayTypeName(schema)
  if (Array.isArray(schema.type)) return schema.type.join(' | ')
  const recordMap = recordMapTypeName(schema)
  if (recordMap) return recordMap
  return typeof schema.type === 'string' ? schema.type : 'any'
}

function fieldFlags(schema: Schema, required: boolean) {
  if (schema.default !== undefined) return `default ${JSON.stringify(schema.default)}`
  return required ? 'required' : 'optional'
}

function fieldLine(name: string, schema: Schema, required: boolean, indent: string) {
  const flags = fieldFlags(schema, required)
  const description = schema.description ?? (schema.$ref ? `See ${refName(schema.$ref)}.` : '')
  return `${indent}- ${name} (${typeName(schema)}, ${flags}): ${description}`
}

function fieldLines(schema: Schema, indent: string, skip: string[] = []): string[] {
  return Object.entries(schema.properties ?? {})
    .filter(([name]) => !skip.includes(name))
    .flatMap(([name, property]) => [
      fieldLine(name, property, schema.required?.includes(name) ?? false, indent),
      ...(property.properties && !property.$ref ? fieldLines(property, `${indent}  `) : []),
    ])
}

function discriminatorOf(variant: Schema): [string, unknown] | undefined {
  for (const [name, property] of Object.entries(variant.properties ?? {})) {
    if (property.const !== undefined) return [name, property.const]
  }
  return undefined
}

export function renderComponent(name: string, schema: Schema): string[] {
  const lines = [`${name}: ${schema.description ?? ''}`.trimEnd()]
  const variants = schema.oneOf ?? schema.anyOf
  if (variants) {
    for (const variant of variants) {
      const [key, tag] = discriminatorOf(variant) ?? ['type', undefined]
      lines.push(
        `- ${key} ${JSON.stringify(tag)}: ${variant.description ?? ''}`.trimEnd(),
        ...fieldLines(variant, '  ', [key]),
      )
    }
  } else {
    lines.push(...fieldLines(schema, ''))
  }
  return lines
}

const refused = (schema: Schema) => 'not' in schema

function mergeVariantProperties(properties: Record<string, Schema>, variant: Schema) {
  for (const [name, property] of Object.entries(variant.properties ?? {})) {
    if (refused(property)) continue
    const known = properties[name]
    if (known?.const !== undefined && property.const !== undefined) {
      const { const: first, ...rest } = known
      properties[name] = { ...rest, enum: [first, property.const] }
    } else {
      properties[name] ??= property
    }
  }
}

export function mergedTransports(root: Schema): Schema {
  const variants = root.oneOf ?? root.anyOf
  if (!variants) return root
  const properties: Record<string, Schema> = {}
  for (const variant of variants) {
    mergeVariantProperties(properties, variant)
  }
  const required = variants
    .map((variant) => variant.required ?? [])
    .reduce((all, next) => all.filter((name) => next.includes(name)))
  return { ...root, oneOf: undefined, anyOf: undefined, properties, required }
}

export function componentOrder(root: Schema, defs: Record<string, Schema>): string[] {
  const order: string[] = []
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit)
    } else if (value && typeof value === 'object') {
      const ref = (value as Schema).$ref
      if (typeof ref === 'string' && !order.includes(refName(ref))) {
        order.push(refName(ref))
        visit(defs[refName(ref)])
      }
      Object.values(value).forEach(visit)
    }
  }
  visit(root)
  return order
}

export function compactJson(value: unknown, indent = ''): string {
  const flat = JSON.stringify(value)
  if (flat.length + indent.length <= 140 || value === null || typeof value !== 'object') return flat
  const inner = `${indent}  `
  if (Array.isArray(value)) {
    return `[\n${value.map((v) => inner + compactJson(v, inner)).join(',\n')}\n${indent}]`
  }
  const entries = Object.entries(value).map(
    ([k, v]) => `${inner}${JSON.stringify(k)}: ${compactJson(v, inner)}`,
  )
  return `{\n${entries.join(',\n')}\n${indent}}`
}
