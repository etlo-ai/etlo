import { expect, test } from 'bun:test'
import { booleanValue, storedBoolean } from './boolean-setting'

test('a boolean setting starts at its default, unticked without one, and holds the box once it is changed', () => {
  expect(booleanValue({ default: true }, undefined)).toBe(true)
  expect(booleanValue({}, undefined)).toBe(false)
  expect(booleanValue({ default: true }, 'false')).toBe(false)
  expect(booleanValue({}, 'true')).toBe(true)
  expect(booleanValue({ default: true }, '')).toBe(false)
})

test('a stored boolean setting is on as true, or as the text "true" a form posts and a hand-edited project file may hold', () => {
  expect([true, 'true', false, 'false', '', undefined, 1].map(storedBoolean)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
    false,
  ])
})
