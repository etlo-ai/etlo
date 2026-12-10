import type jsonata from 'jsonata'
import { INTEGER_TEXT } from '../numbers.ts'
import type { JsonataNode } from './expressions.ts'

type Ordering = '<' | '<=' | '>' | '>='

const ORDERINGS = new Set<unknown>(['<', '<=', '>', '>='])

const ORDER = '__orderByValue'

const SAFE_MIN = BigInt(Number.MIN_SAFE_INTEGER)
const SAFE_MAX = BigInt(Number.MAX_SAFE_INTEGER)

export function orderLargeIntegersByValue(compiled: jsonata.Expression) {
  rewriteOrderings(compiled.ast(), new Set())
  compiled.registerFunction(ORDER, orderByValue)
}

function rewriteOrderings(node: unknown, seen: Set<unknown>) {
  if (!node || typeof node !== 'object' || seen.has(node)) return
  seen.add(node)
  for (const value of Object.values(node)) rewriteOrderings(value, seen)
  const binary = node as JsonataNode
  if (binary.type !== 'binary' || !ORDERINGS.has(binary.value)) return
  const { value, position, lhs, rhs } = binary
  delete binary.lhs
  delete binary.rhs
  Object.assign(binary, {
    type: 'function',
    value: '(',
    procedure: { type: 'variable', value: ORDER, position },
    arguments: [lhs, rhs, { type: 'string', value, position }],
  })
}

function orderByValue(lhs: unknown, rhs: unknown, op: Ordering) {
  const order = exactOrder(lhs, rhs) ?? jsonataOrder(lhs, rhs, op)
  if (typeof order !== 'number') return order
  if (op === '<') return order < 0
  if (op === '<=') return order <= 0
  if (op === '>') return order > 0
  return order >= 0
}

function exactOrder(lhs: unknown, rhs: unknown) {
  const left = largeInteger(lhs)
  const right = largeInteger(rhs)
  if (left === undefined && right === undefined) return undefined
  const leftInteger = left ?? wholeNumberText(lhs)
  const rightInteger = right ?? wholeNumberText(rhs)
  if (leftInteger !== undefined && rightInteger !== undefined) return orderOf(leftInteger - rightInteger)
  if (left !== undefined && typeof rhs === 'number') return orderAgainst(left, rhs)
  if (right !== undefined && typeof lhs === 'number') return -orderAgainst(right, lhs)
  return undefined
}

const wholeNumberText = (value: unknown) =>
  typeof value === 'string' && INTEGER_TEXT.test(value) ? BigInt(value.trim()) : undefined

const orderOf = (difference: bigint) => (difference === 0n ? 0 : difference > 0n ? 1 : -1)

function largeInteger(value: unknown) {
  const integer = wholeNumberText(value)
  if (integer === undefined) return undefined
  return integer < SAFE_MIN || integer > SAFE_MAX ? integer : undefined
}

function orderAgainst(integer: bigint, number: number) {
  const floor = BigInt(Math.floor(number))
  if (integer > floor) return 1
  return integer === floor && Number.isInteger(number) ? 0 : -1
}

function jsonataOrder(lhs: unknown, rhs: unknown, op: Ordering) {
  const comparable = (value: unknown) => value === undefined || ['string', 'number'].includes(typeof value)
  if (!comparable(lhs) || !comparable(rhs)) {
    throw Object.assign(new Error(), { code: 'T2010', token: op, value: comparable(lhs) ? rhs : lhs })
  }
  if (lhs === undefined || rhs === undefined) return undefined
  if (typeof lhs !== typeof rhs) {
    throw Object.assign(new Error(), { code: 'T2009', token: op, value: lhs, value2: rhs })
  }
  const [a, b] = [lhs, rhs] as [string, string]
  if (a === b) return 0
  return a < b ? -1 : 1
}
