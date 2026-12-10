import jsonata from 'jsonata'

export interface ExpressionLimits {
  noun: string
  remedy: string
  steps: number
  timeMs: number
  depth: number
  items: number
  text: number
}

export const EXPRESSION_LIMITS: ExpressionLimits = {
  noun: 'an expression',
  remedy: 'simplify it',
  steps: 10_000,
  timeMs: 1_000,
  depth: 500,
  items: 10_000,
  text: 1_000_000,
}

export interface RecordsLimits extends ExpressionLimits {
  records: number
  size: number
}

export const SMALLER_PAGES = 'ask the API for smaller pages'

export const RECORDS_LIMITS: RecordsLimits = {
  noun: 'a records expression',
  remedy: `simplify it, or ${SMALLER_PAGES}`,
  steps: 2_000_000,
  timeMs: 2_000,
  depth: 500,
  items: 100_000,
  text: 1_000_000,
  records: 50_000,
  size: 10_000_000,
}

const STEP_LIMIT = 'STEP_LIMIT'
const TEXT_LIMIT = 'TEXT_LIMIT'
const ITEMS_LIMIT = 'ITEMS_LIMIT'

class LimitReached extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

const STEPS = Symbol('steps')

export const jsonataOptions = (limits: ExpressionLimits) => ({
  timeout: limits.timeMs,
  stack: limits.depth,
  sequence: limits.items,
})

const BUILDING_NODES = new Set(['function', 'partial', 'apply', 'binary', 'unary'])

// oxlint-disable-next-line etlo/no-double-cast -- jsonata's assign accepts internal hook symbols typed as string
const symbolKey = (name: string) => Symbol.for(name) as unknown as string

// JSONata: checks its timeout only as each evaluation step starts, so one step that runs long or builds a
// huge value gets past it, and a regex runs natively within one step.
export function bindLimits(compiled: jsonata.Expression, limits: ExpressionLimits) {
  // JSONata: calls these before and after each evaluation step, with that evaluation's environment, whose
  // base frame is its own.
  compiled.assign(symbolKey('jsonata.__evaluate_entry'), stepCounter(limits))
  compiled.assign(symbolKey('jsonata.__evaluate_exit'), builtChecker(limits))
  for (const guard of guardedBuiltins(limits)) {
    compiled.registerFunction(guard.name, guarded(guard), guard.signature)
  }
}

function stepCounter(limits: ExpressionLimits) {
  return (_node: unknown, _input: unknown, environment: { base: Record<symbol, number> }) => {
    const base = environment.base
    const steps = (base[STEPS] ?? 0) + 1
    base[STEPS] = steps
    if (steps > limits.steps) throw new LimitReached(STEP_LIMIT)
  }
}

function builtChecker(limits: ExpressionLimits) {
  return (node: { type: string }, _input: unknown, _environment: unknown, result: unknown) => {
    if (!BUILDING_NODES.has(node.type)) return
    if (typeof result === 'string') checkText(result.length, limits)
    if (Array.isArray(result) && result.length > limits.items) throw new LimitReached(ITEMS_LIMIT)
  }
}

function checkText(length: number, limits: ExpressionLimits) {
  if (length > limits.text) throw new LimitReached(TEXT_LIMIT)
}

interface GuardedBuiltin {
  name: string
  signature: string
  check: (...args: never[]) => void
}

export const guardedBuiltins = (limits: ExpressionLimits): GuardedBuiltin[] => [
  {
    name: 'pad',
    signature: '<s-ns?:s>',
    check: (_text: string | undefined, width: number) => checkText(Math.abs(Math.trunc(width)), limits),
  },
  {
    name: 'join',
    signature: '<a<s>s?:s>',
    check: (items: string[] | undefined, separator = '') => {
      if (!items) return
      let length = separator.length * Math.max(0, items.length - 1)
      for (const item of items) length += item.length
      checkText(length, limits)
    },
  },
  {
    name: 'string',
    signature: '<x-b?:s>',
    check: (value: unknown) => {
      if (typeof value !== 'string') checkText(jsonLengthAtLeast(value, limits.text + 1), limits)
    },
  },
]

type NativeFunction = { implementation: (...args: unknown[]) => unknown }
const natives = new Map<string, Promise<NativeFunction>>()

function native(name: string) {
  let found = natives.get(name)
  if (!found) {
    found = jsonata(`$${name}`).evaluate({}) as Promise<NativeFunction>
    natives.set(name, found)
  }
  return found
}

function guarded(guard: GuardedBuiltin) {
  return async function (this: unknown, ...args: unknown[]) {
    ;(guard.check as (...args: unknown[]) => void)(...args)
    const builtin = await native(guard.name)
    return builtin.implementation.apply(this, args)
  }
}

function jsonLengthAtLeast(value: unknown, enough: number): number {
  let length = 0
  const pending: unknown[] = [value]
  while (pending.length > 0 && length < enough) {
    const item = pending.pop()
    if (typeof item === 'string') {
      length += item.length + 2
    } else if (Array.isArray(item)) {
      length += item.length + 1
      for (let i = 0; i < item.length; i++) pending.push(item[i])
    } else if (item && typeof item === 'object') {
      const entries = Object.entries(item)
      length += 2
      for (const [key, entry] of entries) {
        length += key.length + 4
        pending.push(entry)
      }
    } else {
      length += String(item).length
    }
  }
  return length
}

export function limitMessage(code: unknown, expression: string, limits: ExpressionLimits) {
  const most = `the most ${limits.noun} may`
  switch (code) {
    case STEP_LIMIT:
      return `${expression} took more than ${limits.steps.toLocaleString('en')} steps, ${most} take; ${limits.remedy}`
    case 'D1012':
      return `${expression} ran longer than ${limits.timeMs.toLocaleString('en')} ms, ${most} take; ${limits.remedy}`
    case 'D1011':
      return `${expression} nested deeper than ${limits.depth} levels, ${most}; check for runaway recursion`
    case 'D2014':
    case 'D2015':
    case ITEMS_LIMIT:
      return `${expression} built a list longer than ${limits.items.toLocaleString('en')} items, ${most}`
    case TEXT_LIMIT:
      return `${expression} built text longer than ${limits.text.toLocaleString('en')} characters, ${most}`
    default:
      return undefined
  }
}

export function recordsLimitMessage(records: unknown[], expression: string, limits: RecordsLimits) {
  if (records.length > limits.records) {
    return (
      `${expression} returned ${records.length.toLocaleString('en')} records, more than the ` +
      `${limits.records.toLocaleString('en')} ${limits.noun} may return for one page; ${SMALLER_PAGES}`
    )
  }
  if (jsonLengthAtLeast(records, limits.size + 1) > limits.size) {
    return (
      `${expression} returned records longer than ${limits.size.toLocaleString('en')} characters of JSON, the ` +
      `most ${limits.noun} may return for one page; ${SMALLER_PAGES}, or leave out what the stream doesn't store`
    )
  }
  return undefined
}
