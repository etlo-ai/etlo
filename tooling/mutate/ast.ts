import { parse } from '@babel/parser'

export type MutantKind =
  | 'boundary'
  | 'equality'
  | 'logical'
  | 'arithmetic'
  | 'bitwise'
  | 'if-false'
  | 'if-true'
  | 'negate-remove'
  | 'return-bool'
  | 'array-quantifier'
  | 'security-no-redact'
  | 'security-bypass-call'
  | 'ternary-true'
  | 'ternary-false'
  | 'sql-durability'
  | 'sql-boundary'

export interface Mutant {
  id: string
  file: string
  kind: MutantKind
  line: number
  col: number
  start: number
  end: number
  original: string
  replacement: string
  lineText: string
}

export interface LineRange {
  startLine: number
  endLine: number
}

export interface GenerateMutantsInput {
  file: string
  sourceText: string
  lineRanges: readonly LineRange[] | null
  includeSqlDurability: boolean
}

interface AstNode {
  type: string
  start?: number | null
  end?: number | null
  [key: string]: unknown
}

interface BinaryMutationSpec {
  kind: MutantKind
  replacement: string
}

interface Collector {
  sourceText: string
  add: (kind: MutantKind, start: number, end: number, replacement: string) => void
}

const BINARY_MUTATIONS: Record<string, BinaryMutationSpec> = {
  '<': { kind: 'boundary', replacement: '<=' },
  '<=': { kind: 'boundary', replacement: '<' },
  '>': { kind: 'boundary', replacement: '>=' },
  '>=': { kind: 'boundary', replacement: '>' },
  '===': { kind: 'equality', replacement: '!==' },
  '!==': { kind: 'equality', replacement: '===' },
  '&&': { kind: 'logical', replacement: '||' },
  '||': { kind: 'logical', replacement: '&&' },
  '-': { kind: 'arithmetic', replacement: '+' },
  '&': { kind: 'bitwise', replacement: '|' },
}

const SECURITY_BYPASS_CALLS = new Set([
  'assertPermission',
  'refuse',
  'refuseUnsafePath',
  'requireJson',
  'validateId',
  'validateEntry',
  'checkHost',
  'throwIfAborted',
  'delete',
])

const REDACT_CALLS = new Set(['redact', 'maskDeep', 'maskValues'])

const UNWRAPPED_TS_NODES = new Set(['TSAsExpression', 'TSSatisfiesExpression', 'TSNonNullExpression'])

const SKIPPED_CHILD_KEYS = new Set(['loc', 'start', 'end', 'extra', 'type'])

const SQL_DURABILITY_PATTERNS: readonly [RegExp, string, MutantKind][] = [
  [/is distinct from true/g, '= true', 'sql-durability'],
  [/\$\{seq\} >= \$\{liveSeq\}/g, '${seq} > ${liveSeq}', 'sql-boundary'],
  [/where \$\{liveSeq\} is null or /g, 'where ${liveSeq} is not null and ', 'sql-durability'],
  [
    /when matched and s\.\$\{deleted\} then delete/g,
    'when matched and not s.${deleted} then delete',
    'sql-durability',
  ],
  [
    /when not matched and not s\.\$\{deleted\} then insert/g,
    'when not matched then insert',
    'sql-durability',
  ],
  [/and not exists \(select 1/g, 'and exists (select 1', 'sql-durability'],
  [/coalesce\(\$\{deleted\}, false\)/g, 'coalesce(${deleted}, true)', 'sql-durability'],
  [/when matched and s\.\$\{hadLive\} then/g, 'when matched and not s.${hadLive} then', 'sql-durability'],
  [/when matched and \$\{keyOnly\} then/g, 'when matched and false then', 'sql-durability'],
  [/\$\{deleted\} = true/g, '${deleted} = false', 'sql-durability'],
  [/`false as \$\{deleted\}`/g, '`true as ${deleted}`', 'sql-durability'],
  [/`true as \$\{hadLive\}`/g, '`false as ${hadLive}`', 'sql-durability'],
]

function isAstNode(value: unknown): value is AstNode {
  if (typeof value !== 'object' || value === null) return false
  return typeof (value as { type?: unknown }).type === 'string'
}

function nodeOf(value: unknown): AstNode | null {
  return isAstNode(value) ? value : null
}

function stringProp(node: AstNode, key: string): string | null {
  const value = node[key]
  return typeof value === 'string' ? value : null
}

function spanOf(node: AstNode | null): [number, number] | null {
  if (!node || typeof node.start !== 'number' || typeof node.end !== 'number') return null
  if (node.start < 0 || node.start >= node.end) return null
  return [node.start, node.end]
}

function isStringLike(value: unknown): boolean {
  const node = nodeOf(value)
  if (!node) return false
  if (node.type === 'StringLiteral' || node.type === 'TemplateLiteral') return true
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    return isStringLike(node.left) || isStringLike(node.right)
  }
  return false
}

function buildLineStarts(sourceText: string): number[] {
  const starts: number[] = [0]
  for (let index = 0; index < sourceText.length; index++) {
    if (sourceText[index] === '\n') starts.push(index + 1)
  }
  return starts
}

function positionOf(lineStarts: readonly number[], offset: number): { line: number; col: number } {
  let low = 0
  let high = lineStarts.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    const midStart = lineStarts[mid]
    if (midStart !== undefined && midStart <= offset) low = mid
    else high = mid - 1
  }
  const lineStart = lineStarts[low] ?? 0
  return { line: low + 1, col: offset - lineStart + 1 }
}

function operatorRange(
  sourceText: string,
  leftEnd: number,
  rightStart: number,
  op: string,
): [number, number] | null {
  const slice = sourceText.slice(leftEnd, rightStart)
  const index = slice.indexOf(op)
  if (index === -1) return null
  return [leftEnd + index, leftEnd + index + op.length]
}

function isErrorNode(node: AstNode): boolean {
  if (node.type === 'ThrowStatement') return true
  if (node.type !== 'NewExpression') return false
  const callee = nodeOf(node.callee)
  if (!callee || callee.type !== 'Identifier') return false
  const name = stringProp(callee, 'name')
  return name !== null && name.endsWith('Error')
}

function isLoopTerminationTest(testText: string): boolean {
  return (
    testText === 'next.done' || testText.includes('bytesRead === 0') || testText.includes('remaining <= 0')
  )
}

function isContinueOnlyBranch(node: AstNode | null): boolean {
  if (!node) return false
  if (node.type === 'ContinueStatement') return true
  if (node.type !== 'BlockStatement' || !Array.isArray(node.body) || node.body.length !== 1) return false
  const only = nodeOf(node.body[0])
  return only?.type === 'ContinueStatement'
}

function binaryOperands(
  node: AstNode,
): { op: string; left: AstNode; right: AstNode; leftEnd: number; rightStart: number } | null {
  const op = stringProp(node, 'operator')
  const left = nodeOf(node.left)
  const right = nodeOf(node.right)
  if (!op || !left || !right) return null
  if (typeof left.end !== 'number' || typeof right.start !== 'number') return null
  return { op, left, right, leftEnd: left.end, rightStart: right.start }
}

function mutateBinaryOrLogical(node: AstNode, collector: Collector): void {
  const parts = binaryOperands(node)
  if (!parts) return
  const range = operatorRange(collector.sourceText, parts.leftEnd, parts.rightStart, parts.op)
  if (!range) return
  if (parts.op === '+') {
    if (!isStringLike(parts.left) && !isStringLike(parts.right)) {
      collector.add('arithmetic', range[0], range[1], '-')
    }
    return
  }
  const spec = BINARY_MUTATIONS[parts.op]
  if (spec) collector.add(spec.kind, range[0], range[1], spec.replacement)
}

function mutateIfStatement(node: AstNode, collector: Collector): void {
  const test = nodeOf(node.test)
  const span = spanOf(test)
  if (!span) return
  const testText = collector.sourceText.slice(span[0], span[1])
  if (isLoopTerminationTest(testText)) return
  collector.add('if-false', span[0], span[1], 'false')
  if (!isContinueOnlyBranch(nodeOf(node.consequent))) {
    collector.add('if-true', span[0], span[1], 'true')
  }
}

function mutateUnaryExpression(node: AstNode, parent: AstNode | null, collector: Collector): void {
  if (node.operator !== '!') return
  if (parent?.type === 'IfStatement' && parent.test === node) return
  const nodeSpan = spanOf(node)
  const argSpan = spanOf(nodeOf(node.argument))
  if (!nodeSpan || !argSpan) return
  collector.add('negate-remove', nodeSpan[0], nodeSpan[1], collector.sourceText.slice(argSpan[0], argSpan[1]))
}

function mutateReturnStatement(node: AstNode, collector: Collector): void {
  const argument = nodeOf(node.argument)
  if (!argument || argument.type !== 'BooleanLiteral' || typeof argument.value !== 'boolean') return
  const span = spanOf(argument)
  if (!span) return
  collector.add('return-bool', span[0], span[1], argument.value ? 'false' : 'true')
}

function mutateQuantifierCall(callee: AstNode, collector: Collector): void {
  const prop = nodeOf(callee.property)
  if (!prop || prop.type !== 'Identifier') return
  const propSpan = spanOf(prop)
  const name = stringProp(prop, 'name')
  if (!propSpan) return
  if (name === 'some') collector.add('array-quantifier', propSpan[0], propSpan[1], 'every')
  else if (name === 'every') collector.add('array-quantifier', propSpan[0], propSpan[1], 'some')
}

function mutateRedactCall(node: AstNode, callee: AstNode, collector: Collector): void {
  if (node.type !== 'CallExpression') return
  const name = stringProp(callee, 'name')
  if (!name || !REDACT_CALLS.has(name)) return
  if (!Array.isArray(node.arguments) || node.arguments.length === 0) return
  const callSpan = spanOf(node)
  const argSpan = spanOf(nodeOf(node.arguments[0]))
  if (callSpan && argSpan) {
    collector.add(
      'security-no-redact',
      callSpan[0],
      callSpan[1],
      collector.sourceText.slice(argSpan[0], argSpan[1]),
    )
  }
}

function mutateCallExpression(node: AstNode, collector: Collector): void {
  const callee = nodeOf(node.callee)
  if (!callee) return
  if (callee.type === 'MemberExpression' || callee.type === 'OptionalMemberExpression') {
    mutateQuantifierCall(callee, collector)
    return
  }
  if (callee.type === 'Identifier') mutateRedactCall(node, callee, collector)
}

function callTargetName(expr: AstNode | null): string | null {
  if (!expr || (expr.type !== 'CallExpression' && expr.type !== 'OptionalCallExpression')) return null
  const callee = nodeOf(expr.callee)
  if (!callee) return null
  if (callee.type === 'Identifier') return stringProp(callee, 'name')
  if (callee.type !== 'MemberExpression' && callee.type !== 'OptionalMemberExpression') return null
  const prop = nodeOf(callee.property)
  return prop?.type === 'Identifier' ? stringProp(prop, 'name') : null
}

function mutateExpressionStatement(node: AstNode, collector: Collector): void {
  const name = callTargetName(nodeOf(node.expression))
  if (!name || !SECURITY_BYPASS_CALLS.has(name)) return
  const span = spanOf(node)
  if (span) collector.add('security-bypass-call', span[0], span[1], 'void 0;')
}

function mutateConditionalExpression(node: AstNode, parent: AstNode | null, collector: Collector): void {
  if (parent?.type === 'TemplateLiteral') return
  if (isStringLike(node.consequent) && isStringLike(node.alternate)) return
  const testSpan = spanOf(nodeOf(node.test))
  if (!testSpan) return
  collector.add('ternary-true', testSpan[0], testSpan[1], 'true')
  collector.add('ternary-false', testSpan[0], testSpan[1], 'false')
}

function applyNodeMutators(
  node: AstNode,
  parent: AstNode | null,
  inThrowOrError: boolean,
  collector: Collector,
): void {
  switch (node.type) {
    case 'BinaryExpression':
    case 'LogicalExpression':
      if (!inThrowOrError) mutateBinaryOrLogical(node, collector)
      return
    case 'IfStatement':
      mutateIfStatement(node, collector)
      return
    case 'UnaryExpression':
      if (!inThrowOrError) mutateUnaryExpression(node, parent, collector)
      return
    case 'ReturnStatement':
      mutateReturnStatement(node, collector)
      return
    case 'CallExpression':
    case 'OptionalCallExpression':
      mutateCallExpression(node, collector)
      return
    case 'ExpressionStatement':
      mutateExpressionStatement(node, collector)
      return
    case 'ConditionalExpression':
      if (!inThrowOrError) mutateConditionalExpression(node, parent, collector)
      return
    default:
      return
  }
}

function shouldSkipChildKey(node: AstNode, key: string): boolean {
  if (SKIPPED_CHILD_KEYS.has(key)) return true
  switch (node.type) {
    case 'ForStatement':
      return key === 'update'
    case 'VariableDeclarator':
      return key === 'id'
    case 'ObjectProperty':
      return key === 'key' && !node.computed
    case 'MemberExpression':
    case 'OptionalMemberExpression':
      return key === 'property' && !node.computed
    default:
      return false
  }
}

function shouldSkipNode(node: AstNode): boolean {
  if (node.type.startsWith('TS') && !UNWRAPPED_TS_NODES.has(node.type)) return true
  if (node.type === 'ImportDeclaration' || node.type === 'ExportAllDeclaration') return true
  return node.type === 'ExportNamedDeclaration' && !node.declaration
}

function walkAst(
  value: unknown,
  parent: AstNode | null,
  inThrowOrError: boolean,
  collector: Collector,
): void {
  const node = nodeOf(value)
  if (!node || shouldSkipNode(node)) return
  if (UNWRAPPED_TS_NODES.has(node.type)) {
    walkAst(node.expression, node, inThrowOrError, collector)
    return
  }
  const nextInError = inThrowOrError || isErrorNode(node)
  applyNodeMutators(node, parent, inThrowOrError, collector)
  for (const key of Object.keys(node)) {
    if (shouldSkipChildKey(node, key)) continue
    const child = node[key]
    if (Array.isArray(child)) {
      for (const item of child) walkAst(item, node, nextInError, collector)
    } else if (isAstNode(child)) {
      walkAst(child, node, nextInError, collector)
    }
  }
}

function addSqlDurabilityMutants(sourceText: string, collector: Collector): void {
  for (const [pattern, replacement, kind] of SQL_DURABILITY_PATTERNS) {
    for (const match of sourceText.matchAll(pattern)) {
      if (match.index !== undefined) {
        collector.add(kind, match.index, match.index + match[0].length, replacement)
      }
    }
  }
}

function overlapsLineRanges(startLine: number, endLine: number, ranges: readonly LineRange[]): boolean {
  return ranges.some((range) => endLine >= range.startLine && startLine <= range.endLine)
}

export function applyMutant(sourceText: string, mutant: Mutant): string {
  return sourceText.slice(0, mutant.start) + mutant.replacement + sourceText.slice(mutant.end)
}

export function generateMutants(input: GenerateMutantsInput): Mutant[] {
  const { file, sourceText, lineRanges, includeSqlDurability } = input
  const plugins: ('typescript' | 'jsx')[] =
    file.endsWith('.tsx') || file.endsWith('.jsx') ? ['typescript', 'jsx'] : ['typescript']
  const ast = parse(sourceText, { sourceType: 'module', plugins, errorRecovery: false })
  const lines = sourceText.split('\n')
  const lineStarts = buildLineStarts(sourceText)
  const mutants: Mutant[] = []
  const seenKeys = new Set<string>()

  const collector: Collector = {
    sourceText,
    add(kind, start, end, replacement) {
      if (start < 0 || end > sourceText.length || start >= end) return
      const original = sourceText.slice(start, end)
      if (original === replacement) return
      const key = `${start}:${end}:${replacement}`
      if (seenKeys.has(key)) return
      const startPos = positionOf(lineStarts, start)
      const endPos = positionOf(lineStarts, end - 1)
      if (lineRanges !== null && !overlapsLineRanges(startPos.line, endPos.line, lineRanges)) return
      seenKeys.add(key)
      mutants.push({
        id: `${file}#${mutants.length + 1}`,
        file,
        kind,
        line: startPos.line,
        col: startPos.col,
        start,
        end,
        original,
        replacement,
        lineText: (lines[startPos.line - 1] ?? '').trim(),
      })
    },
  }

  walkAst(ast.program, null, false, collector)
  if (includeSqlDurability) addSqlDurabilityMutants(sourceText, collector)
  return mutants
}
