import { describe, expect, test } from 'bun:test'
import { maskManySafe, maskTextSafe } from './masking.ts'

describe('maskTextSafe', () => {
  test('returns masked text on success and fallback when mask throws or returns undefined', async () => {
    expect(await maskTextSafe('secret', async () => ['***'], 'fallback')).toBe('***')
    expect(await maskTextSafe('secret', async () => [], 'fallback')).toBe('fallback')
    expect(
      await maskTextSafe(
        'secret',
        async () => {
          throw new Error('store unavailable')
        },
        'fallback',
      ),
    ).toBe('fallback')
  })
})

describe('maskManySafe', () => {
  test('returns empty array for empty input without calling mask', async () => {
    let called = false
    const result = await maskManySafe(
      [],
      async () => {
        called = true
        return []
      },
      'fallback',
    )
    expect(result).toEqual([])
    expect(called).toBe(false)
  })

  test('uses string fallback for missing slots and when mask throws', async () => {
    expect(await maskManySafe(['a', 'b'], async () => ['masked-a'], 'hidden')).toEqual(['masked-a', 'hidden'])
    expect(
      await maskManySafe(
        ['a', 'b'],
        async () => {
          throw new Error('cannot read secrets')
        },
        'hidden',
      ),
    ).toEqual(['hidden', 'hidden'])
  })

  test('uses function fallback per index for missing slots and when mask throws', async () => {
    expect(
      await maskManySafe(
        ['a', 'b'],
        async () => ['masked-a'],
        (index) => `hidden-${index}`,
      ),
    ).toEqual(['masked-a', 'hidden-1'])
    expect(
      await maskManySafe(
        ['a', 'b', 'c'],
        async () => {
          throw new Error('cannot read secrets')
        },
        (index) => `hidden-${index}`,
      ),
    ).toEqual(['hidden-0', 'hidden-1', 'hidden-2'])
  })
})
