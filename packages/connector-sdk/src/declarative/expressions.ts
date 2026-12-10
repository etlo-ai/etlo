import jsonata from 'jsonata'
import { evalPlainPath, plainPathOf } from './plain-path.ts'
import { redact } from '../connector.ts'
import { EXPRESSION_FUNCTIONS } from './expression-functions.ts'
import {
  bindLimits,
  EXPRESSION_LIMITS,
  jsonataOptions,
  limitMessage,
  recordsLimitMessage,
  type ExpressionLimits,
  type RecordsLimits,
} from './expression-limits.ts'
import {
  LONE_EXPRESSION,
  SCOPES,
  type ExpressionInput,
  type ExpressionReference,
  type RecordsInput,
} from './expression-scopes.ts'
import { orderLargeIntegersByValue } from './large-integers.ts'

export { EXPRESSION_LIMITS, RECORDS_LIMITS, SMALLER_PAGES, type RecordsLimits } from './expression-limits.ts'
export {
  COMPUTED_SCOPES,
  DISCOVERED_SCOPES,
  FILE_URL_SCOPES,
  ITEM_SCOPES,
  knownScope,
  LONE_EXPRESSION,
  PAGE_SCOPES,
  PARAM_SCOPES,
  RECORDS_HOOK_SCOPES,
  type ExpressionInput,
  type ExpressionReference,
  type RecordsInput,
} from './expression-scopes.ts'

function expressionData(input: ExpressionInput | RecordsInput) {
  if (!('credentialObtained' in input) && !('withheldSecrets' in input)) return input
  const { credentialObtained: _hook, withheldSecrets: _withheld, ...data } = input
  return data
}

const maskedSecrets = (input: ExpressionInput) => ({ ...input.withheldSecrets, ...input.secrets })

export type JsonataNode = Record<string, unknown> & { type: string }

type ExpressionPart = {
  source: string
  expression: jsonata.Expression
  plainRef: ExpressionReference | undefined
  plainPath: readonly string[] | undefined
  readsSecrets: boolean
  literals: readonly string[]
}

type TemplatePart = { text: string } | ExpressionPart

const REGEX_FROM_TEXT = new Set(['eval', 'parseTime'])

export class Template<Limits extends ExpressionLimits = ExpressionLimits> {
  private constructor(
    readonly text: string,
    private readonly parts: TemplatePart[],
    private readonly limits: Limits,
  ) {}

  static parse(text: string): Template | { error: string }
  static parse<Limits extends ExpressionLimits>(
    text: string,
    limits: Limits,
  ): Template<Limits> | { error: string }
  static parse(text: string, limits: ExpressionLimits = EXPRESSION_LIMITS): Template | { error: string } {
    if (!text.includes('{{')) return new Template(text, text.length > 0 ? [{ text }] : [], limits)
    const split = splitTemplate(text)
    if ('error' in split) return split
    const parts: TemplatePart[] = []
    for (const part of split.parts) {
      if ('text' in part) {
        parts.push(part)
        continue
      }
      const expression = compile(part.source, limits)
      if ('error' in expression) {
        return { error: `{{ ${part.source} }} isn't a valid expression: ${expression.error}` }
      }
      const ast = astOf(expression.compiled)
      parts.push({
        source: part.source,
        expression: expression.compiled,
        plainRef: plainReference(ast),
        plainPath: plainPathOf(ast),
        readsSecrets: readsSecrets(ast),
        literals: stringLiterals(ast),
      })
    }
    return new Template(text, parts, limits)
  }

  references(): ExpressionReference[] {
    const reads = this.inputReads().flatMap((read): ExpressionReference[] =>
      read === WHOLE_INPUT ? SCOPES.map((scope) => ({ scope })) : [read],
    )
    // JSONata: the tree of a ?: b holds a twice, as the condition and as the value.
    const unique = new Map(reads.map((read) => [`${read.scope}.${read.key ?? ''}`, read]))
    return [...unique.values()]
  }

  readsWholeInput() {
    return this.inputReads().includes(WHOLE_INPUT)
  }

  private inputReads() {
    return this.expressions().flatMap((part) => readsOf(astOf(part.expression)))
  }

  plainReferences() {
    return this.expressions().flatMap((part) => part.plainRef ?? [])
  }

  runsRegex() {
    return this.expressions().some((part) => runsRegex(astOf(part.expression)))
  }

  withExpressionsAs(stand: string) {
    return this.parts.map((part) => ('text' in part ? part.text : stand)).join('')
  }

  async render(input: ExpressionInput, where: string) {
    let text = ''
    for (const part of this.parts) {
      if ('text' in part) {
        text += part.text
        continue
      }
      const value = await this.evaluate(part, input, where)
      text += asText(value)
    }
    return text
  }

  async value(input: ExpressionInput, where: string) {
    const part = this.soleExpression()
    if (!part) return this.render(input, where)
    return this.evaluate(part, input, where)
  }

  async optionalValue(input: ExpressionInput, where: string) {
    const part = this.soleExpression()
    if (!part) return this.render(input, where)
    const value = await this.run(part, input, where)
    if (value !== undefined && value !== null && value !== '') {
      return this.derive(part, plainJson(value), input)
    }
    if (part.plainRef?.scope === 'secrets' && part.plainRef.key !== undefined) {
      throw new Error(`${where}: Missing secrets.${part.plainRef.key}`)
    }
    return undefined
  }

  async optionalText(input: ExpressionInput, where: string) {
    const value = await this.optionalValue(input, where)
    return value === undefined ? undefined : asText(value)
  }

  async compute(input: ExpressionInput, where: string) {
    const sole = this.soleExpression()
    if (sole) {
      const value = await this.run(sole, input, where)
      return plainJson(value)
    }
    let text = ''
    for (const part of this.parts) {
      if ('text' in part) {
        text += part.text
        continue
      }
      const value = await this.run(part, input, where)
      if (value !== undefined && value !== null) text += asText(plainJson(value))
    }
    return text
  }

  async records(
    this: Template<RecordsLimits>,
    input: RecordsInput,
    where: string,
    secrets: Record<string, string>,
  ) {
    const part = this.soleExpression()
    if (!part) throw new Error(`${where} must be ${LONE_EXPRESSION}`)
    const value = await this.run(part, input, where, secrets)
    const items = recordList(value)
    const expression = `{{ ${part.source} }}`
    for (const [i, item] of items.entries()) {
      if (isRecord(item)) continue
      throw new Error(
        `${where}: ${expression} gave ${kindOf(item)} as item ${i + 1}, not an object; each item becomes one ` +
          'record, so wrap a plain value in one, e.g. $.{ "value": $ }',
      )
    }
    const over = recordsLimitMessage(items, expression, this.limits)
    if (over) throw new Error(`${where}: ${over}`)
    return items.map((item) => plainJson(item) as Record<string, unknown>)
  }

  expressionOnly() {
    return this.soleExpression() !== undefined
  }

  private expressions() {
    return this.parts.filter((part): part is ExpressionPart => 'source' in part)
  }

  private soleExpression() {
    const [part] = this.parts
    return this.parts.length === 1 && part && 'source' in part ? part : undefined
  }

  private derive(part: ExpressionPart, value: unknown, input: ExpressionInput) {
    const obtained = input.credentialObtained
    if (!obtained || typeof value !== 'string') return value
    if (part.plainRef?.scope === 'secrets') return value
    if (part.literals.includes(value)) return value
    if (part.readsSecrets) obtained(value)
    return value
  }

  private async run(
    part: ExpressionPart,
    input: ExpressionInput | RecordsInput,
    where: string,
    secrets?: Record<string, string>,
  ) {
    if (part.plainPath !== undefined) {
      const fast = evalPlainPath(part.plainPath, input)
      if (fast.hit) return fast.value
    }
    let value: unknown
    try {
      value = await part.expression.evaluate(expressionData(input))
    } catch (error) {
      const resolvedSecrets = secrets ?? ('secrets' in input ? maskedSecrets(input) : {})
      const masked = { ...resolvedSecrets, ...this.quotedSecrets(part, error) }
      const message = failure(part.source, error, this.limits)
      // oxlint-disable-next-line preserve-caught-error -- JSONata's error holds the value it failed on, which may be a secret
      throw new Error(redact(`${where}: ${message}`, masked))
    }
    return value
  }

  // JSONata: an error quotes the values it failed on in value and value2.
  private quotedSecrets(part: ExpressionPart, error: unknown) {
    if (!part.readsSecrets) return {}
    const quoted: Record<string, string> = {}
    for (const key of ['value', 'value2'] as const) {
      const value = (error as Partial<Record<typeof key, unknown>> | null)?.[key]
      if (value === undefined || value === null) continue
      quoted[`quoted:${key}`] = typeof value === 'string' ? value : JSON.stringify(value)
    }
    return quoted
  }

  private async evaluate(part: ExpressionPart, input: ExpressionInput, where: string) {
    const value = await this.run(part, input, where)
    if (value !== undefined && value !== null && value !== '') {
      return this.derive(part, plainJson(value), input)
    }
    if (part.plainRef?.key !== undefined) {
      throw new Error(`${where}: Missing ${part.plainRef.scope}.${part.plainRef.key}`)
    }
    if (value === '') return value
    throw new Error(
      redact(
        `${where}: {{ ${part.source} }} gave no value; give a fallback, e.g. "x ?: 'default'"`,
        maskedSecrets(input),
      ),
    )
  }
}

export function truthy(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.some(truthy)
  if (typeof value === 'object') return Object.keys(value).length > 0
  return false
}

// JSONata: a list it builds carries a sequence property of its own, and a function it gives can be neither
// cloned nor written as JSON.
function plainJson(value: unknown): unknown {
  if (typeof value === 'function') return undefined
  if (Array.isArray(value)) return value.map(plainJson)
  if (!value || typeof value !== 'object') return value
  const plain: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) plain[key] = plainJson(item)
  return plain
}

function recordList(value: unknown): unknown[] {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value
  return [value]
}

const isRecord = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value)

function kindOf(value: unknown) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'a list'
  if (typeof value === 'boolean') return 'true or false'
  return `a ${typeof value}`
}

function asText(value: unknown) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function splitTemplate(
  text: string,
): { parts: ({ text: string } | { source: string })[] } | { error: string } {
  const parts: ({ text: string } | { source: string })[] = []
  let at = 0
  for (;;) {
    const open = text.indexOf('{{', at)
    if (open === -1) break
    if (open > at) parts.push({ text: text.slice(at, open) })
    const close = expressionEnd(text, open + 2)
    if (close === -1) return { error: `"${text}" opens {{ at character ${open + 1} without a matching }}` }
    const source = text.slice(open + 2, close).trim()
    if (!source) return { error: `"${text}" has an empty {{ }}` }
    parts.push({ source })
    at = close + 2
  }
  if (at < text.length) parts.push({ text: text.slice(at) })
  return { parts }
}

function expressionEnd(text: string, from: number) {
  let depth = 0
  let quote: string | null = null
  for (let i = from; i < text.length; i++) {
    const char = text.charAt(i)
    if (quote) {
      if (char === '\\') i++
      else if (char === quote) quote = null
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char
    } else if (char === '{') {
      depth++
    } else if (char === '}') {
      if (depth === 0 && text[i + 1] === '}') return i
      depth = Math.max(0, depth - 1)
    }
  }
  return -1
}

// oxlint-disable-next-line etlo/no-double-cast -- jsonata's ExprNode types omit internal AST fields we inspect
const astOf = (compiled: jsonata.Expression) => compiled.ast() as unknown as JsonataNode

function compile(
  source: string,
  limits: ExpressionLimits,
): { compiled: jsonata.Expression } | { error: string } {
  let compiled: jsonata.Expression
  try {
    compiled = jsonata(source, jsonataOptions(limits))
  } catch (error) {
    return { error: jsonataMessage(error) }
  }
  restoreCopiedRegexes(astOf(compiled))
  orderLargeIntegersByValue(compiled)
  for (const fn of EXPRESSION_FUNCTIONS) {
    compiled.registerFunction(fn.name, fn.implementation as (...args: unknown[]) => unknown, fn.signature)
  }
  bindLimits(compiled, limits)
  return { compiled }
}

// JSONata: 2.2.2 parses a ?: b and a ?? b with a JSON copy of a as the condition (inside $exists() for ??),
// where a /regex/ becomes {}, and a itself as the then.
function restoreCopiedRegexes(node: JsonataNode) {
  if (node.type === 'condition' && node.then) {
    const condition = node.condition as JsonataNode
    const then = node.then as JsonataNode
    restoreRegexes(condition, then)
    const [argument] = (condition.arguments as JsonataNode[] | undefined) ?? []
    if (argument) restoreRegexes(argument, then)
  }
  for (const child of allChildren(node)) restoreCopiedRegexes(child)
}

function restoreRegexes(copy: JsonataNode, original: JsonataNode) {
  if (copy.type !== original.type) return
  if (copy.type === 'regex' && !(copy.value instanceof RegExp) && original.value instanceof RegExp) {
    copy.value = original.value
    return
  }
  for (const [key, value] of Object.entries(copy)) {
    const counterpart = original[key]
    if (Array.isArray(value) && Array.isArray(counterpart)) {
      value.forEach((item, i) => restoreAt(item, counterpart[i]))
    } else {
      restoreAt(value, counterpart)
    }
  }
}

function restoreAt(copy: unknown, original: unknown) {
  if (isNode(copy) && isNode(original)) restoreRegexes(copy, original)
}

const isNode = (value: unknown): value is JsonataNode =>
  !!value && typeof value === 'object' && typeof (value as JsonataNode).type === 'string'

// JSONata: $eval fails with code D3121, holding the error it hit under error.
function errorCode(error: unknown): unknown {
  const failed = error as { code?: unknown; error?: unknown } | null
  if (failed?.code === 'D3121') return errorCode(failed.error)
  return failed?.code
}

function failure(source: string, error: unknown, limits: ExpressionLimits) {
  const code = errorCode(error)
  const expression = `{{ ${source} }}`
  const limit = limitMessage(code, expression, limits)
  if (limit) return limit
  if (code === 'T1006') {
    return `${expression} calls a function that doesn't exist; expressions have JSONata's functions and the library in the format reference, and no I/O`
  }
  return `${expression} failed: ${jsonataMessage(error)}`
}

function jsonataMessage(error: unknown) {
  if (error instanceof Error && !('position' in error)) return error.message
  const { message, position } = (error ?? {}) as { message?: unknown; position?: unknown }
  const text = typeof message === 'string' ? message : String(error)
  return typeof position === 'number' ? `${text} (at character ${position})` : text
}

function plainReference(node: JsonataNode) {
  if (node.type !== 'path' || hasStages(node)) return undefined
  const steps = node.steps as JsonataNode[]
  if (steps.length > 2 || !steps.every((step) => step.type === 'name' && !hasStages(step))) return undefined
  const [scope, key] = steps.map((step) => String(step.value))
  if (scope === undefined) return undefined
  return { scope, ...(key !== undefined ? { key } : {}) }
}

function runsRegex(node: JsonataNode): boolean {
  if (node.type === 'regex') return true
  if (node.type === 'variable' && REGEX_FROM_TEXT.has(String(node.value))) return true
  return allChildren(node).some(runsRegex)
}

function stringLiterals(node: JsonataNode): string[] {
  const own = node.type === 'string' ? [String(node.value)] : []
  return [...own, ...allChildren(node).flatMap(stringLiterals)]
}

function allChildren(node: JsonataNode) {
  const children = childNodes(node).map(({ child }) => child)
  const steps = (node.steps as JsonataNode[] | undefined) ?? []
  return [...children, ...steps]
}

const hasStages = (node: JsonataNode) => 'stages' in node || 'predicate' in node || 'group' in node

const WHOLE_INPUT = 'the whole input'

type InputRead = ExpressionReference | typeof WHOLE_INPUT

const readsSecrets = (node: JsonataNode) =>
  readsOf(node).some((read) => read === WHOLE_INPUT || read.scope === 'secrets')

// JSONata: $$ is the input anywhere (a variable named '$' in the tree); $ is the value being read (a variable
// named ''), which at the top is the input.
const holdsInput = (node: JsonataNode, ofInput: boolean) =>
  node.type === 'variable' && (node.value === '$' || (node.value === '' && ofInput))

// JSONata: $eval evaluates text against the input, so the tree can't show what it reads.
function readsWholeInput(node: JsonataNode, ofInput: boolean) {
  if (node.type === 'variable' && node.value === 'eval') return true
  if (holdsInput(node, ofInput)) return true
  return ofInput && (node.type === 'wildcard' || node.type === 'descendant')
}

// JSONata: a name at the top of a path reads the input, except inside a filter or a later step of a path,
// where it reads the value being filtered; $$ reads the input from anywhere.
function readsOf(node: JsonataNode, ofInput = true): InputRead[] {
  if (node.type === 'path') return pathReads(node, ofInput)
  const own: InputRead[] = readsWholeInput(node, ofInput) ? [WHOLE_INPUT] : []
  const children = childNodes(node).flatMap(({ child, sameInput }) => readsOf(child, ofInput && sameInput))
  return [...own, ...children]
}

// JSONata: only a path's first step is evaluated against the path's own input; a later step reads the step
// before, which is the input again after $ or $$.
function pathReads(node: JsonataNode, ofInput: boolean) {
  const steps = node.steps as JsonataNode[]
  const reads: InputRead[] = []
  let stepOfInput = ofInput
  for (const [i, step] of steps.entries()) {
    const passesInput = holdsInput(step, stepOfInput) && i < steps.length - 1
    if (step.type === 'name' || passesInput) {
      if (step.type === 'name' && stepOfInput) reads.push(referenceAt(step, steps[i + 1]))
      const children = childNodes(step)
      reads.push(...children.flatMap(({ child, sameInput }) => readsOf(child, stepOfInput && sameInput)))
    } else {
      reads.push(...readsOf(step, stepOfInput))
    }
    stepOfInput = passesInput
  }
  reads.push(...childNodes(node).flatMap(({ child }) => readsOf(child, false)))
  return reads
}

function referenceAt(head: JsonataNode, next: JsonataNode | undefined) {
  const scope = String(head.value)
  if (hasStages(head) || next?.type !== 'name') return { scope }
  return { scope, key: String(next.value) }
}

function childNodes(node: JsonataNode): { child: JsonataNode; sameInput: boolean }[] {
  const children: { child: JsonataNode; sameInput: boolean }[] = []
  const collect = (value: unknown, sameInput: boolean) => {
    if (Array.isArray(value)) {
      for (const item of value) collect(item, sameInput)
    } else if (value && typeof value === 'object' && typeof (value as JsonataNode).type === 'string') {
      children.push({ child: value as JsonataNode, sameInput })
    }
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'steps') continue
    collect(value, !['stages', 'predicate', 'group'].includes(key))
  }
  return children
}
