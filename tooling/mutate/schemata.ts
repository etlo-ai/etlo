import { parse } from '@babel/parser'
import type { Mutant } from './ast.ts'

interface AstNode {
  type: string
  start?: number | null
  end?: number | null
  [key: string]: unknown
}

interface NumberedMutant {
  num: number
  mutant: Mutant
}

type PatchKind =
  | 'wrap-bin'
  | 'wrap-log'
  | 'wrap-log-chain'
  | 'wrap-neg'
  | 'wrap-ret'
  | 'wrap-quant'
  | 'wrap-redact'
  | 'wrap-bypass'

interface NodePatch {
  start: number
  end: number
  kind: PatchKind
  node: AstNode
  entries: NumberedMutant[]
}

interface CondTestPatch {
  idTrue: number
  idFalse: number
}

export interface CompiledSchemata {
  code: string
  mutantByNum: Map<number, Mutant>
  fallbackNums: Set<number>
}

const UNWRAPPED_TS_NODES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'])
const SKIPPED_CHILD_KEYS = new Set(['loc', 'start', 'end', 'extra', 'type'])
const FUNCTION_BOUNDARY_TYPES = new Set([
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
])

const RUNTIME_PREAMBLE = `
const __G = globalThis as Record<string, unknown>;
function __EB(id: number, op: string, repl: string, l: unknown, r: unknown): unknown {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) h[id] = 1;
  const active = __G.__ETLO_M__ === id ? repl : op;
  const a = l as number;
  const b = r as number;
  switch (active) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '===': return l === r;
    case '!==': return l !== r;
    case '-': return a - b;
    case '+': return a + b;
    case '&': return a & b;
    case '|': return a | b;
    default: return false;
  }
}
function __EL(id: number, isAnd: boolean, fl: () => unknown, fr: () => unknown): unknown {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) h[id] = 1;
  const v = fl();
  const flipped = __G.__ETLO_M__ === id;
  return (Boolean(v) !== flipped) === isAnd ? fr() : v;
}
function __EN(id: number, v: unknown): unknown {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) h[id] = 1;
  return __G.__ETLO_M__ === id ? v : !v;
}
function __EC(idT: number, idF: number): boolean | undefined {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) {
    if (idT) h[idT] = 1;
    if (idF) h[idF] = 1;
  }
  const m = __G.__ETLO_M__;
  if (idT && m === idT) return true;
  if (idF && m === idF) return false;
  return undefined;
}
function __EH(id: number): boolean {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) h[id] = 1;
  return __G.__ETLO_M__ === id;
}
function __ER(id: number, fn: (...a: unknown[]) => unknown, first: unknown, ...rest: unknown[]): unknown {
  const h = __G.__ETLO_H__ as Uint8Array | null | undefined;
  if (h) h[id] = 1;
  return __G.__ETLO_M__ === id ? first : fn(first, ...rest);
}
`

function isAstNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}

function asAstNode(value: unknown): AstNode | null {
  return isAstNode(value) ? value : null
}

function nodeSpan(node: AstNode | null): [number, number] | null {
  if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return null
  return [node.start, node.end]
}

function containsAwaitOrYield(value: unknown): boolean {
  const node = asAstNode(value)
  if (!node) return false
  if (node.type === 'AwaitExpression' || node.type === 'YieldExpression') return true
  if (FUNCTION_BOUNDARY_TYPES.has(node.type)) return false
  for (const key of Object.keys(node)) {
    if (SKIPPED_CHILD_KEYS.has(key)) continue
    const child = node[key]
    if (Array.isArray(child)) {
      if (child.some(containsAwaitOrYield)) return true
    } else if (containsAwaitOrYield(child)) {
      return true
    }
  }
  return false
}

function hasNestedLogicalChild(node: AstNode): boolean {
  if (node.type !== 'LogicalExpression') return false
  const left = asAstNode(node.left)
  const right = asAstNode(node.right)
  return left?.type === 'LogicalExpression' || right?.type === 'LogicalExpression'
}

function collectLogicalChainMutants(state: ScanState, node: AstNode, out: NumberedMutant[]): void {
  if (node.type !== 'LogicalExpression') return
  const left = asAstNode(node.left)
  const right = asAstNode(node.right)
  const op = typeof node.operator === 'string' ? node.operator : null
  if (!left || !right || !op) return
  const hits = findOperatorMutants(state, left, right, op)
  if (hits) out.push(...hits)
  collectLogicalChainMutants(state, left, out)
  collectLogicalChainMutants(state, right, out)
}

interface ScanState {
  readonly sourceText: string
  readonly bySpan: ReadonlyMap<string, NumberedMutant[]>
  readonly matchedNums: Set<number>
  readonly nodePatches: Map<AstNode, NodePatch>
  readonly condTestPatches: Map<AstNode, CondTestPatch>
}

function findOperatorMutants(
  state: ScanState,
  left: AstNode,
  right: AstNode,
  op: string,
): NumberedMutant[] | null {
  if (typeof left.end !== 'number' || typeof right.start !== 'number') return null
  const slice = state.sourceText.slice(left.end, right.start)
  const offset = slice.indexOf(op)
  if (offset === -1) return null
  const start = left.end + offset
  return state.bySpan.get(`${start}:${start + op.length}`) ?? null
}

function recordPatch(state: ScanState, node: AstNode, kind: PatchKind, entries: NumberedMutant[]): void {
  const span = nodeSpan(node)
  if (!span || entries.length === 0) return
  for (const entry of entries) state.matchedNums.add(entry.num)
  state.nodePatches.set(node, { start: span[0], end: span[1], kind, node, entries })
}

function scanLogicalNode(state: ScanState, node: AstNode, parent: AstNode | null): boolean {
  if (node.type !== 'LogicalExpression') return false
  if (parent?.type === 'LogicalExpression') return true
  if (!hasNestedLogicalChild(node)) return false
  const entries: NumberedMutant[] = []
  collectLogicalChainMutants(state, node, entries)
  recordPatch(state, node, 'wrap-log-chain', entries)
  return true
}

function scanBinaryOrLogical(state: ScanState, node: AstNode, parent: AstNode | null): void {
  if (scanLogicalNode(state, node, parent)) return
  const left = asAstNode(node.left)
  const right = asAstNode(node.right)
  const op = typeof node.operator === 'string' ? node.operator : null
  if (!left || !right || !op) return
  const hits = findOperatorMutants(state, left, right, op)
  if (!hits) return
  recordPatch(state, node, node.type === 'LogicalExpression' ? 'wrap-log' : 'wrap-bin', hits)
}

const COND_TRUE_KINDS = new Set(['if-true', 'ternary-true'])
const COND_FALSE_KINDS = new Set(['if-false', 'ternary-false'])

function hitsAtSpan(
  state: ScanState,
  span: [number, number] | null,
  predicate: (kind: string) => boolean,
): NumberedMutant[] {
  if (!span) return []
  return state.bySpan.get(`${span[0]}:${span[1]}`)?.filter((entry) => predicate(entry.mutant.kind)) ?? []
}

function scanConditionTest(state: ScanState, node: AstNode): void {
  const test = asAstNode(node.test)
  const hits = hitsAtSpan(
    state,
    nodeSpan(test),
    (kind) => COND_TRUE_KINDS.has(kind) || COND_FALSE_KINDS.has(kind),
  )
  if (!test || hits.length === 0) return
  for (const entry of hits) state.matchedNums.add(entry.num)
  const idTrue = hits.find((entry) => COND_TRUE_KINDS.has(entry.mutant.kind))?.num ?? 0
  const idFalse = hits.find((entry) => COND_FALSE_KINDS.has(entry.mutant.kind))?.num ?? 0
  state.condTestPatches.set(test, { idTrue, idFalse })
}

function scanCall(state: ScanState, node: AstNode): void {
  const callee = asAstNode(node.callee)
  if (!callee) return
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    const hits = hitsAtSpan(
      state,
      nodeSpan(asAstNode(callee.property)),
      (kind) => kind === 'array-quantifier',
    )
    recordPatch(state, node, 'wrap-quant', hits)
    return
  }
  if (node.type === 'CallExpression' && callee.type === 'Identifier') {
    const hits = hitsAtSpan(state, nodeSpan(node), (kind) => kind === 'security-no-redact')
    recordPatch(state, node, 'wrap-redact', hits)
  }
}

function scanReturn(state: ScanState, node: AstNode): void {
  const arg = asAstNode(node.argument)
  if (arg?.type !== 'BooleanLiteral') return
  const hits = hitsAtSpan(state, nodeSpan(arg), (kind) => kind === 'return-bool')
  recordPatch(state, arg, 'wrap-ret', hits)
}

function scanSingleNode(state: ScanState, node: AstNode, parent: AstNode | null): void {
  switch (node.type) {
    case 'BinaryExpression':
    case 'LogicalExpression':
      scanBinaryOrLogical(state, node, parent)
      return
    case 'IfStatement':
    case 'ConditionalExpression':
      scanConditionTest(state, node)
      return
    case 'UnaryExpression':
      if (node.operator === '!') {
        recordPatch(
          state,
          node,
          'wrap-neg',
          hitsAtSpan(state, nodeSpan(node), (kind) => kind === 'negate-remove'),
        )
      }
      return
    case 'ReturnStatement':
      scanReturn(state, node)
      return
    case 'CallExpression':
    case 'OptionalCallExpression':
      scanCall(state, node)
      return
    case 'ExpressionStatement':
      recordPatch(
        state,
        node,
        'wrap-bypass',
        hitsAtSpan(state, nodeSpan(node), (kind) => kind === 'security-bypass-call'),
      )
      return
    default:
      return
  }
}

function shouldSkipScan(node: AstNode): boolean {
  if (node.type.startsWith('TS') && !UNWRAPPED_TS_NODES.has(node.type)) return true
  return node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration'
}

function scanTree(state: ScanState, value: unknown, parent: AstNode | null): void {
  const node = asAstNode(value)
  if (!node || shouldSkipScan(node)) return
  scanSingleNode(state, node, parent)
  for (const key of Object.keys(node)) {
    if (SKIPPED_CHILD_KEYS.has(key)) continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) scanTree(state, item, node)
    } else if (isAstNode(child)) {
      scanTree(state, child, node)
    }
  }
}

interface RangeReplacement {
  start: number
  end: number
  emit: () => string
}

interface EmitState {
  readonly sourceText: string
  readonly nodePatches: ReadonlyMap<AstNode, NodePatch>
  readonly condTestPatches: ReadonlyMap<AstNode, CondTestPatch>
  readonly sqlMutants: readonly NumberedMutant[]
  readonly matchedNums: Set<number>
}

function isPatched(state: EmitState, node: AstNode): boolean {
  return state.nodePatches.has(node) || state.condTestPatches.has(node)
}

function isPatchedChildInRange(
  state: EmitState,
  node: AstNode,
  parentNode: AstNode,
  start: number,
  end: number,
): [number, number] | null {
  if (node === parentNode || !isPatched(state, node)) return null
  const span = nodeSpan(node)
  return span && span[0] >= start && span[1] <= end ? span : null
}

function collectDirectChildPatches(
  state: EmitState,
  value: unknown,
  parentNode: AstNode,
  start: number,
  end: number,
  out: RangeReplacement[],
): void {
  const node = asAstNode(value)
  if (!node) return
  const matchedSpan = isPatchedChildInRange(state, node, parentNode, start, end)
  if (matchedSpan) {
    out.push({ start: matchedSpan[0], end: matchedSpan[1], emit: () => emitNode(state, node) })
    return
  }
  for (const key of Object.keys(node)) {
    if (SKIPPED_CHILD_KEYS.has(key)) continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) collectDirectChildPatches(state, item, parentNode, start, end, out)
    } else if (isAstNode(child)) {
      collectDirectChildPatches(state, child, parentNode, start, end, out)
    }
  }
}

function emitSqlReplacement(entry: NumberedMutant): string {
  const { num, mutant } = entry
  if (mutant.original.startsWith('`') && mutant.original.endsWith('`')) {
    return `(__EH(${num})?${mutant.replacement}:${mutant.original})`
  }
  return `\${__EH(${num})?\`${mutant.replacement}\`:\`${mutant.original}\`}`
}

function emitRange(state: EmitState, start: number, end: number, parentNode: AstNode | null): string {
  const items: RangeReplacement[] = []
  if (parentNode) collectDirectChildPatches(state, parentNode, parentNode, start, end, items)
  for (const entry of state.sqlMutants) {
    const insideRange = entry.mutant.start >= start && entry.mutant.end <= end
    const insideChild = items.some((item) => entry.mutant.start >= item.start && entry.mutant.end <= item.end)
    if (!insideRange || insideChild) continue
    state.matchedNums.add(entry.num)
    items.push({
      start: entry.mutant.start,
      end: entry.mutant.end,
      emit: () => emitSqlReplacement(entry),
    })
  }
  items.sort((a, b) => a.start - b.start)
  let out = ''
  let cursor = start
  for (const item of items) {
    if (item.start < cursor) continue
    out += state.sourceText.slice(cursor, item.start)
    out += item.emit()
    cursor = item.end
  }
  return out + state.sourceText.slice(cursor, end)
}

function emitQuantifierPatch(state: EmitState, patch: NodePatch, entry: NumberedMutant): string {
  const callee = asAstNode(patch.node.callee)
  const objNode = callee ? asAstNode(callee.object) : null
  const argNodes = Array.isArray(patch.node.arguments) ? patch.node.arguments : []
  if (!callee || !objNode) return emitRange(state, patch.start, patch.end, patch.node)
  const obj = emitNode(state, objNode)
  const args = argNodes
    .map((arg) => {
      const argNode = asAstNode(arg)
      return argNode ? emitNode(state, argNode) : ''
    })
    .join(',')
  const optDot = callee.type === 'OptionalMemberExpression' && callee.optional ? '?.' : ''
  const optCall = patch.node.type === 'OptionalCallExpression' && patch.node.optional ? '?.' : ''
  const propExpr = `__EH(${entry.num})?${JSON.stringify(entry.mutant.replacement)}:${JSON.stringify(entry.mutant.original)}`
  return `((${obj})${optDot}[${propExpr}]${optCall}(${args}))`
}

function emitRedactPatch(state: EmitState, patch: NodePatch, entry: NumberedMutant): string {
  const callee = asAstNode(patch.node.callee)
  const fnName = callee && typeof callee.name === 'string' ? callee.name : null
  const argNodes = Array.isArray(patch.node.arguments) ? patch.node.arguments : []
  if (!fnName) return emitRange(state, patch.start, patch.end, patch.node)
  const args = argNodes
    .map((arg) => {
      const argNode = asAstNode(arg)
      return argNode ? emitNode(state, argNode) : ''
    })
    .join(',')
  return `__ER(${entry.num},${fnName},${args})`
}

function emitBinaryPatch(state: EmitState, patch: NodePatch, entry: NumberedMutant): string {
  const left = asAstNode(patch.node.left)
  const right = asAstNode(patch.node.right)
  if (!left || !right) return emitRange(state, patch.start, patch.end, patch.node)
  return `__EB(${entry.num},${JSON.stringify(entry.mutant.original)},${JSON.stringify(entry.mutant.replacement)},(${emitNode(state, left)}),(${emitNode(state, right)}))`
}

function emitLogicalPatch(state: EmitState, patch: NodePatch, entry: NumberedMutant): string {
  const left = asAstNode(patch.node.left)
  const right = asAstNode(patch.node.right)
  if (!left || !right) return emitRange(state, patch.start, patch.end, patch.node)
  const leftCode = emitNode(state, left)
  const rightCode = emitNode(state, right)
  if (containsAwaitOrYield(left) || containsAwaitOrYield(right)) {
    return `(__EH(${entry.num})?((${leftCode})${entry.mutant.replacement}(${rightCode})):((${leftCode})${entry.mutant.original}(${rightCode})))`
  }
  return `__EL(${entry.num},${entry.mutant.original === '&&' ? 'true' : 'false'},()=>(${leftCode}),()=>(${rightCode}))`
}

function emitLogicalChainPatch(state: EmitState, patch: NodePatch): string {
  const baseCode = emitRange(state, patch.start, patch.end, patch.node)
  const rawSlice = state.sourceText.slice(patch.start, patch.end)
  let expr = `(${baseCode})`
  for (let i = patch.entries.length - 1; i >= 0; i--) {
    const entry = patch.entries[i]
    if (!entry) continue
    const relStart = entry.mutant.start - patch.start
    const relEnd = entry.mutant.end - patch.start
    const mutatedSlice = rawSlice.slice(0, relStart) + entry.mutant.replacement + rawSlice.slice(relEnd)
    expr = `(__EH(${entry.num})?(${mutatedSlice}):${expr})`
  }
  return expr
}

function emitPatch(state: EmitState, patch: NodePatch): string {
  const entry = patch.entries[0]
  if (!entry) return emitRange(state, patch.start, patch.end, patch.node)
  switch (patch.kind) {
    case 'wrap-bin':
      return emitBinaryPatch(state, patch, entry)
    case 'wrap-log':
      return emitLogicalPatch(state, patch, entry)
    case 'wrap-log-chain':
      return emitLogicalChainPatch(state, patch)
    case 'wrap-neg': {
      const arg = asAstNode(patch.node.argument)
      return arg
        ? `__EN(${entry.num},(${emitNode(state, arg)}))`
        : emitRange(state, patch.start, patch.end, patch.node)
    }
    case 'wrap-ret':
      return `(__EH(${entry.num})?${entry.mutant.replacement}:${entry.mutant.original})`
    case 'wrap-quant':
      return emitQuantifierPatch(state, patch, entry)
    case 'wrap-redact':
      return emitRedactPatch(state, patch, entry)
    case 'wrap-bypass':
      return `{if(!__EH(${entry.num})){${emitRange(state, patch.start, patch.end, patch.node)}}}`
  }
}

function emitNode(state: EmitState, node: AstNode): string {
  const span = nodeSpan(node)
  if (!span) return ''
  const patch = state.nodePatches.get(node)
  const inner = patch ? emitPatch(state, patch) : emitRange(state, span[0], span[1], node)
  const cond = state.condTestPatches.get(node)
  if (cond) return `(__EC(${cond.idTrue},${cond.idFalse})??(${inner}))`
  return inner
}

function indexMutants(mutants: readonly Mutant[]) {
  const mutantByNum = new Map<number, Mutant>()
  const bySpan = new Map<string, NumberedMutant[]>()
  const sqlMutants: NumberedMutant[] = []
  for (let i = 0; i < mutants.length; i++) {
    const mutant = mutants[i]
    if (!mutant) continue
    const num = i + 1
    mutantByNum.set(num, mutant)
    if (mutant.kind === 'sql-durability' || mutant.kind === 'sql-boundary') {
      sqlMutants.push({ num, mutant })
      continue
    }
    const key = `${mutant.start}:${mutant.end}`
    const existing = bySpan.get(key)
    if (existing) existing.push({ num, mutant })
    else bySpan.set(key, [{ num, mutant }])
  }
  return { mutantByNum, bySpan, sqlMutants }
}

export function compileSchemata(
  file: string,
  sourceText: string,
  mutants: readonly Mutant[],
): CompiledSchemata {
  const plugins: ('typescript' | 'jsx')[] =
    file.endsWith('.tsx') || file.endsWith('.jsx') ? ['typescript', 'jsx'] : ['typescript']
  const ast = parse(sourceText, { sourceType: 'module', plugins, errorRecovery: false })
  const { mutantByNum, bySpan, sqlMutants } = indexMutants(mutants)
  const matchedNums = new Set<number>()
  const nodePatches = new Map<AstNode, NodePatch>()
  const condTestPatches = new Map<AstNode, CondTestPatch>()

  scanTree({ sourceText, bySpan, matchedNums, nodePatches, condTestPatches }, ast.program, null)
  const body = emitRange(
    { sourceText, nodePatches, condTestPatches, sqlMutants, matchedNums },
    0,
    sourceText.length,
    asAstNode(ast.program),
  )

  const fallbackNums = new Set<number>()
  for (const num of mutantByNum.keys()) {
    if (!matchedNums.has(num)) fallbackNums.add(num)
  }
  return { code: `${RUNTIME_PREAMBLE}\n${body}`, mutantByNum, fallbackNums }
}
