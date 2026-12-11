import { isRecord, lookupCatalogTable, type CatalogIndex } from './ast.ts'

export interface ExplainPlanNode {
  name: string
  extra: Record<string, unknown>
  children: ExplainPlanNode[]
}

export const PROJECTION_ONLY = new Set(['PROJECTION'])
export const PROJECTION_OR_FILTER = new Set(['PROJECTION', 'FILTER'])

function toPlanNode(raw: unknown): ExplainPlanNode | null {
  if (!isRecord(raw) || typeof raw.name !== 'string') return null
  const extra = isRecord(raw.extra_info) ? raw.extra_info : {}
  const rawChildren = Array.isArray(raw.children) ? raw.children : []
  const children: ExplainPlanNode[] = []
  for (const child of rawChildren) {
    const parsed = toPlanNode(child)
    if (parsed !== null) children.push(parsed)
  }
  return { name: raw.name, extra, children }
}

export function parseExplainPlan(planJson: string | null | undefined): ExplainPlanNode[] {
  if (!planJson) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(planJson)
  } catch {
    return []
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const roots: ExplainPlanNode[] = []
  for (const item of list) {
    const node = toPlanNode(item)
    if (node !== null) roots.push(node)
  }
  return roots
}

export function planCardinality(node: ExplainPlanNode): number | null {
  const raw = node.extra['Estimated Cardinality']
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

const CARD_PASSTHROUGH_OPS = new Set(['PROJECTION', 'FILTER', 'ORDER_BY'])

function unionCardinality(children: readonly ExplainPlanNode[]): number | null {
  if (children.length === 0) return null
  let total = 0
  for (const child of children) {
    const card = resolvedPlanCardinality(child)
    if (card === null) return null
    total += card
  }
  return total
}

export function resolvedPlanCardinality(node: ExplainPlanNode): number | null {
  const direct = planCardinality(node)
  if (direct !== null) return direct
  if (node.name === 'DUMMY_SCAN' || node.name === 'UNGROUPED_AGGREGATE') return 1
  if (node.name === 'EMPTY_RESULT') return 0
  if (node.name === 'UNION') return unionCardinality(node.children)
  if (CARD_PASSTHROUGH_OPS.has(node.name) && node.children.length === 1 && node.children[0]) {
    return resolvedPlanCardinality(node.children[0])
  }
  return null
}

export function planExtraStrings(node: ExplainPlanNode, key: string): string[] {
  const raw = node.extra[key]
  if (typeof raw === 'string') return raw.trim() === '' ? [] : [raw]
  if (Array.isArray(raw)) {
    return raw.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  }
  return []
}

export function normalizePlanTable(raw: string): string {
  const trimmed = raw.trim().replaceAll('"', '').toLowerCase()
  const parts = trimmed.split('.')
  return parts.length === 3 ? `${parts[1]}.${parts[2]}` : trimmed
}

export function walkPlanNodes(
  nodes: readonly ExplainPlanNode[],
  visit: (node: ExplainPlanNode, ancestors: readonly ExplainPlanNode[]) => void,
  ancestors: readonly ExplainPlanNode[] = [],
) {
  for (const node of nodes) {
    visit(node, ancestors)
    walkPlanNodes(node.children, visit, [...ancestors, node])
  }
}

export function unwrapPassthrough(
  node: ExplainPlanNode,
  passNames: ReadonlySet<string>,
): ExplainPlanNode | null {
  let current: ExplainPlanNode | undefined = node.children[0]
  while (current && passNames.has(current.name)) {
    if (current.children.length !== 1) return null
    current = current.children[0]
  }
  return current ?? null
}

function isTransparentOrderAncestor(ancestor: ExplainPlanNode, child: ExplainPlanNode): boolean {
  if (ancestor.name === 'PROJECTION') return true
  // DuckDB: materialized CTE nodes put the CTE body in children[0] and the outer query in children[1].
  return ancestor.name === 'CTE' && ancestor.children[1] === child
}

export function effectiveNonProjectionParent(
  ancestors: readonly ExplainPlanNode[],
  node?: ExplainPlanNode,
): ExplainPlanNode | null {
  let current = node
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const ancestor = ancestors[i]
    if (!ancestor) continue
    if (current && isTransparentOrderAncestor(ancestor, current)) {
      current = ancestor
      continue
    }
    if (!current && ancestor.name === 'PROJECTION') continue
    return ancestor
  }
  return null
}

export function scanNodeTableRows(node: ExplainPlanNode, catalog: CatalogIndex): number {
  const card = planCardinality(node) ?? 0
  const tableRaw = planExtraStrings(node, 'Table')[0]
  if (!tableRaw) return card
  const info = lookupCatalogTable(catalog, normalizePlanTable(tableRaw))
  return Math.max(card, info?.rows ?? 0)
}

export function subtreeMaxScanRows(node: ExplainPlanNode, catalog: CatalogIndex): number {
  let maxRows = planCardinality(node) ?? 0
  walkPlanNodes([node], (cur) => {
    if (cur.name === 'SEQ_SCAN') {
      maxRows = Math.max(maxRows, scanNodeTableRows(cur, catalog))
    }
  })
  return maxRows
}
