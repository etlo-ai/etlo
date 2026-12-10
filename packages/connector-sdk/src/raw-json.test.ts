import { describe, expect, test } from 'bun:test'
import { canonicalJson, isRawJson, parsePreservingNumbers, rawJson, rawJsonText } from './raw-json.ts'

describe('rawJson', () => {
  test('round-trips through structuredClone so connector subprocesses keep the brand', () => {
    const wrapped = rawJson('{"id":9007199254740993}')
    const cloned = structuredClone(wrapped)
    expect(isRawJson(cloned)).toBe(true)
    expect(rawJsonText(cloned)).toBe('{"id":9007199254740993}')
  })

  test('never matches an ordinary JSON object that happens to use the same key names', () => {
    const plain = JSON.parse('{"__etlo_raw_json":"null"}')
    const lookalike = JSON.parse('{"__etlo_raw_json":"null","__etlo_raw_json_brand":1}')
    expect(isRawJson(plain)).toBe(false)
    expect(isRawJson(lookalike)).toBe(false)
  })

  test('canonicalJson keeps integers past 2^53 and high-precision decimals intact', () => {
    expect(canonicalJson('{"id": 9007199254740993, "n": 0.1000000000000000055511151231257827}')).toBe(
      '{"id":9007199254740993,"n":0.1000000000000000055511151231257827}',
    )
    expect(canonicalJson('null')).toBeNull()
  })

  test('parsePreservingNumbers preserves numeric source tokens when re-serialized', () => {
    const parsed = parsePreservingNumbers('[12345678901234567890.5]')
    expect(JSON.stringify(parsed)).toBe('[12345678901234567890.5]')
  })
})
