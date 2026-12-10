import type { ColumnType, JsonSchemaProperty, SchemaEvolution, StreamSchema } from './connector.ts'
import { columnType } from './column-type.ts'
import { addMisfit, misfit, MISFITS_FIELD, misfitsOf } from './misfits.ts'

export interface TableLayout {
  name: string
  columns: Record<string, ColumnType>
  primaryKey: string[]
}

interface ChildLayout extends TableLayout {
  field: string
  parentKey: string[]
}

interface SplitRecord {
  row: Record<string, unknown>
  children: Record<string, Record<string, unknown>[]>
}

export interface StreamLayout {
  table: TableLayout
  children: ChildLayout[]
  directFields: ReadonlyMap<string, string> | null
  column(field: string): string | undefined
  split(record: Record<string, unknown>): SplitRecord
}

const MAX_DEPTH = 3

const SYMBOL_WORDS: Record<string, string> = {
  '+': 'plus',
  '#': 'number',
  '%': 'percent',
  '&': 'and',
  '@': 'at',
}

export function columnName(field: string) {
  let text = field.replace(/[+#%&@]/g, (symbol) => ` ${SYMBOL_WORDS[symbol]} `)
  text = text.replace(/(^|[^a-zA-Z0-9])-(?=\d)/g, '$1 minus ')
  text = text.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
  text = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (text === '') return 'column'
  return /^\d/.test(text) ? `_${text}` : text
}

class Names {
  private readonly taken = new Set<string>()

  constructor(reserved: Iterable<string> = []) {
    for (const name of reserved) this.taken.add(name)
  }

  has(name: string) {
    return this.taken.has(name)
  }

  take(wanted: string) {
    let name = wanted
    for (let n = 2; this.taken.has(name); n++) name = `${wanted}_${n}`
    this.taken.add(name)
    return name
  }
}

interface Leaf {
  column: string
  path: string[]
  type: ColumnType
}

interface DirectLeaf {
  column: string
  field: string
}

interface ChildPlan {
  layout: ChildLayout
  leaves: Leaf[]
  valueColumn?: string
}

const typesOf = (property: JsonSchemaProperty) =>
  (Array.isArray(property.type) ? property.type : [property.type]).filter((type) => type !== 'null')

function isObjectWithFields(property: JsonSchemaProperty | undefined): property is JsonSchemaProperty & {
  properties: Record<string, JsonSchemaProperty>
} {
  if (!property?.properties || Object.keys(property.properties).length === 0) return false
  const types = typesOf(property)
  return types.length === 1 && types[0] === 'object'
}

function itemsOf(property: JsonSchemaProperty | undefined) {
  if (!property?.items) return undefined
  const types = typesOf(property)
  if (types.length !== 1 || types[0] !== 'array') return undefined
  if (isObjectWithFields(property.items)) return property.items
  return columnType(property.items) === 'JSON' ? undefined : property.items
}

const wordOf = (field: string, property: JsonSchemaProperty | undefined) =>
  columnName(typeof property?.singular === 'string' ? property.singular : field)

const ownField = (object: object, field: string) =>
  Object.hasOwn(object, field) ? (object as Record<string, unknown>)[field] : undefined

function kindOf(value: unknown) {
  if (Array.isArray(value)) return 'an array'
  return typeof value === 'object' ? 'an object' : `a ${typeof value}`
}

function readLeaf(source: unknown, leaf: Leaf, row: Record<string, unknown>, place?: string) {
  let value = source
  const { path } = leaf
  for (const [depth, segment] of path.entries()) {
    if (value === null || value === undefined) {
      value = undefined
      break
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      const at = [...(place ? [place] : []), ...path.slice(0, depth)].join('.')
      addMisfit(row, misfit(leaf.column, value, `${leaf.type}: ${at} is ${kindOf(value)}, not an object`))
      value = undefined
      break
    }
    value = ownField(value, segment)
  }
  row[leaf.column] = value
}

export function normalizeStream(stream: StreamSchema): StreamLayout {
  return new LayoutBuilder(stream, new Names([stream.name])).build()
}

export function normalizeStreams(streams: StreamSchema[]) {
  const tableNames = new Names(streams.map((stream) => stream.name))
  return streams.map((stream) => ({ stream, layout: new LayoutBuilder(stream, tableNames).build() }))
}

export function evolveStreamLayout(layout: StreamLayout, changes: SchemaEvolution): StreamLayout {
  const added = Object.entries(changes.addColumns ?? {}).filter(
    ([name]) => !Object.hasOwn(layout.table.columns, name),
  )
  const widened = Object.entries(changes.widenColumns ?? {}).filter(([name]) =>
    Object.hasOwn(layout.table.columns, name),
  )
  if (added.length === 0 && widened.length === 0) return layout
  const columns: Record<string, ColumnType> = { ...layout.table.columns }
  for (const [name, type] of added) columns[name] = type
  for (const [name, type] of widened) columns[name] = type
  const addedNames = added.map(([name]) => name)
  const hasProto = addedNames.some((name) => name in Object.prototype)
  const directFields =
    layout.directFields !== null && !hasProto
      ? new Map([...layout.directFields, ...addedNames.map((name): [string, string] => [name, name])])
      : null
  const addedSet = new Set(addedNames)
  return {
    table: { ...layout.table, columns },
    children: layout.children,
    directFields,
    column: (field) => layout.column(field) ?? (addedSet.has(field) ? field : undefined),
    split: (record) => {
      const base = layout.split(record)
      if (record !== null && typeof record === 'object' && !Array.isArray(record)) {
        for (const name of addedNames) {
          base.row[name] = Object.hasOwn(record, name) ? record[name] : undefined
        }
      }
      return base
    },
  }
}

class LayoutBuilder {
  private readonly properties: Record<string, JsonSchemaProperty>
  private readonly names: Names
  private readonly leaves: Leaf[] = []
  private readonly fieldColumns = new Map<string, string>()
  private readonly children: ChildPlan[] = []

  constructor(
    private readonly stream: StreamSchema,
    private readonly tableNames: Names,
  ) {
    this.properties = stream.jsonSchema?.properties ?? {}
    this.names = new Names()
  }

  build(): StreamLayout {
    for (const field of Object.keys(this.stream.columns)) {
      if (this.isColumn(field)) this.fieldColumns.set(field, this.names.take(columnName(field)))
    }
    for (const [field, type] of Object.entries(this.stream.columns)) this.place(field, type)
    const columns = Object.fromEntries(this.leaves.map((leaf) => [leaf.column, leaf.type]))
    const primaryKey = this.stream.primaryKey.map(
      (field) => this.fieldColumns.get(field) ?? columnName(field),
    )
    const table = { name: this.stream.name, columns, primaryKey }
    const children = this.children.map((child) => child.layout)
    const leaves = this.leaves
    const plans = this.children
    const fieldColumns = this.fieldColumns
    const plan = buildSplitPlan(leaves, plans, primaryKey, fieldColumns)
    const directFields =
      plan.nested.length === 0 && plan.plans.length === 0 && !plan.hasProtoDirect
        ? new Map(plan.direct.map(({ column, field }) => [column, field]))
        : null
    return {
      table,
      children,
      directFields,
      column: (field) => fieldColumns.get(field),
      split: (record) => splitRecord(record, plan),
    }
  }

  private isColumn(field: string) {
    const property = this.properties[field]
    if (this.stream.columns[field] !== 'JSON') return true
    if (isObjectWithFields(property)) return false
    return !(this.keyed() && itemsOf(property))
  }

  private keyed() {
    return this.stream.primaryKey.length > 0
  }

  private place(field: string, type: ColumnType) {
    const property = this.properties[field]
    const column = this.fieldColumns.get(field)
    if (column) {
      this.leaves.push({ column, path: [field], type })
      return
    }
    if (isObjectWithFields(property)) {
      this.flatten(property, [field], wordOf(field, property), 1, this.leaves, this.names)
      return
    }
    const items = itemsOf(property)
    if (property && items) this.addChild(field, property, items)
  }

  private flatten(
    object: JsonSchemaProperty & { properties: Record<string, JsonSchemaProperty> },
    path: string[],
    prefix: string,
    depth: number,
    leaves: Leaf[],
    names: Names,
  ) {
    for (const [key, property] of Object.entries(object.properties)) {
      const column = prefix ? `${prefix}_${columnName(key)}` : columnName(key)
      if (isObjectWithFields(property) && depth < MAX_DEPTH) {
        const nested = prefix ? `${prefix}_${wordOf(key, property)}` : wordOf(key, property)
        this.flatten(property, [...path, key], nested, depth + 1, leaves, names)
        continue
      }
      leaves.push({ column: names.take(column), path: [...path, key], type: columnType(property) })
    }
  }

  private addChild(field: string, property: JsonSchemaProperty, items: JsonSchemaProperty) {
    const names = new Names()
    const columns: Record<string, ColumnType> = {}
    const parentKey: string[] = []
    for (const key of this.stream.primaryKey) {
      const column = this.foldedInto(key, parentKey) ?? names.take(this.parentKeyColumn(key))
      parentKey.push(column)
      const keyType = this.stream.columns[key]
      if (keyType) columns[column] = keyType
    }
    const leaves: Leaf[] = []
    let valueColumn: string | undefined
    if (isObjectWithFields(items)) {
      this.flatten(items, [], '', 1, leaves, names)
    } else {
      valueColumn = names.take('value')
      columns[valueColumn] = columnType(items)
    }
    for (const leaf of leaves) columns[leaf.column] = leaf.type
    const name = this.childName(field, property)
    const layout = { name, field, columns, primaryKey: [], parentKey }
    this.children.push({ layout, leaves, ...(valueColumn ? { valueColumn } : {}) })
  }

  private foldedInto(key: string, parentKey: string[]) {
    const wanted = this.parentKeyColumn(key)
    const earlier = this.stream.primaryKey.slice(0, parentKey.length)
    const pair = earlier.findIndex(
      (other, j) =>
        this.parentKeyColumn(other) === wanted &&
        columnName(other) !== columnName(key) &&
        parentKey.filter((column) => column === parentKey[j]).length === 1,
    )
    return pair >= 0 ? parentKey[pair] : undefined
  }

  private childName(field: string, property: JsonSchemaProperty) {
    const wanted = `${this.stream.name}_${wordOf(field, property)}`
    const fallback = `${this.stream.name}_${columnName(field)}`
    if (this.tableNames.has(wanted) && !this.tableNames.has(fallback)) return this.tableNames.take(fallback)
    return this.tableNames.take(wanted)
  }

  private parentKeyColumn(key: string) {
    const column = columnName(key)
    const prefix = `${this.stream.name}_`
    const named = column === this.stream.name || column.startsWith(prefix)
    return named ? column : `${prefix}${column}`
  }
}

interface SplitPlan {
  direct: DirectLeaf[]
  hasProtoDirect: boolean
  nested: Leaf[]
  leaves: Leaf[]
  plans: ChildPlan[]
  primaryKey: string[]
  fieldColumns: Map<string, string>
}

function buildSplitPlan(
  leaves: Leaf[],
  plans: ChildPlan[],
  primaryKey: string[],
  fieldColumns: Map<string, string>,
): SplitPlan {
  const direct: DirectLeaf[] = []
  const nested: Leaf[] = []
  let hasProtoDirect = false
  for (const leaf of leaves) {
    const [field] = leaf.path
    if (leaf.path.length === 1 && field !== undefined) {
      if (field in Object.prototype) hasProtoDirect = true
      direct.push({ column: leaf.column, field })
    } else {
      nested.push(leaf)
    }
  }
  return { direct, hasProtoDirect, nested, leaves, plans, primaryKey, fieldColumns }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function readDirect(
  record: Record<string, unknown>,
  direct: DirectLeaf[],
  row: Record<string, unknown>,
  fast: boolean,
) {
  if (fast) {
    for (const entry of direct) row[entry.column] = record[entry.field]
    return
  }
  for (const entry of direct) {
    row[entry.column] = Object.hasOwn(record, entry.field) ? record[entry.field] : undefined
  }
}

function copyMisfits(
  record: Record<string, unknown>,
  row: Record<string, unknown>,
  fieldColumns: Map<string, string>,
) {
  if (record === null || typeof record !== 'object' || !Array.isArray(record[MISFITS_FIELD])) return
  for (const found of misfitsOf(record)) {
    addMisfit(row, { ...found, column: fieldColumns.get(found.column) ?? found.column })
  }
}

function splitRecord(record: Record<string, unknown>, plan: SplitPlan): SplitRecord {
  const { direct, hasProtoDirect, nested, leaves, plans, primaryKey, fieldColumns } = plan
  const row: Record<string, unknown> = {}
  copyMisfits(record, row, fieldColumns)
  if (record !== null && typeof record === 'object' && !Array.isArray(record)) {
    readDirect(record, direct, row, !hasProtoDirect && isPlainObject(record))
    for (const leaf of nested) readLeaf(record, leaf, row)
  } else {
    for (const leaf of leaves) readLeaf(record, leaf, row)
  }
  const children: Record<string, Record<string, unknown>[]> = {}
  for (const child of plans) {
    children[child.layout.name] = childRows(record, row, child, primaryKey)
  }
  return { row, children }
}

const isAbsent = (value: unknown) => value === null || value === undefined

const sameKeyValue = (a: unknown, b: unknown) =>
  a === b || (typeof a !== 'object' && typeof b !== 'object' && String(a) === String(b))

const shownKeyValue = (value: unknown) => (typeof value === 'string' ? `'${value}'` : String(value))

type KeyField = [field: string, value: unknown]

function foldedKeyError(
  child: ChildLayout,
  column: string,
  [first, firstValue]: KeyField,
  [second, secondValue]: KeyField,
) {
  return new Error(
    `A record's ${first} is ${shownKeyValue(firstValue)} and its ${second} is ${shownKeyValue(secondValue)}, ` +
      `but the child table ${child.name} keeps the two in one parent-key column, ${column}, since they were taken ` +
      'to hold one value. Rather than give its rows only one of them, the stream stopped at this record. ' +
      `If ${first} and ${second} can differ, rename one of the key fields so that it names a column of its own ` +
      'in the child table.',
  )
}

function childParentKey(row: Record<string, unknown>, child: ChildLayout, primaryKey: string[]) {
  const key: Record<string, unknown> = {}
  const heldFrom = new Map<string, string>()
  for (const [i, column] of child.parentKey.entries()) {
    const field = primaryKey[i]
    if (field === undefined) continue
    const value = row[field]
    const from = heldFrom.get(column)
    if (from !== undefined && !isAbsent(key[column])) {
      if (!isAbsent(value) && !sameKeyValue(key[column], value)) {
        throw foldedKeyError(child, column, [from, key[column]], [field, value])
      }
      continue
    }
    key[column] = value
    heldFrom.set(column, field)
  }
  return key
}

function childRows(
  record: Record<string, unknown>,
  row: Record<string, unknown>,
  plan: ChildPlan,
  primaryKey: string[],
) {
  const { field, name } = plan.layout
  const items = ownField(record, field)
  if (items === null || items === undefined) return []
  if (!Array.isArray(items)) {
    addMisfit(row, misfit(name, items, `JSON: ${field} is ${kindOf(items)}, not an array`))
    return []
  }
  if (items.length === 0) return []
  const parentKey = childParentKey(row, plan.layout, primaryKey)
  const rows: Record<string, unknown>[] = []
  for (const item of items) {
    const child: Record<string, unknown> = { ...parentKey }
    if (plan.valueColumn) child[plan.valueColumn] = item
    for (const leaf of plan.leaves) readLeaf(item, leaf, child, `${field}[]`)
    rows.push(child)
  }
  return rows
}
