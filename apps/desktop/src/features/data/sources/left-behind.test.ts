import { expect, test } from 'bun:test'
import type { LeftBehind } from '~/lib/engine'
import { deletionLeftToast, settingsSavedToast } from './left-behind'

const left: LeftBehind[] = [
  {
    kind: 'statement',
    what: 'The slot etlo_a is still there.',
    statement: "select drop('etlo_a')",
    madeBy: 'etlo',
  },
  {
    kind: 'statement',
    what: 'The publication etlo_a is still there.',
    statement: 'drop publication x',
    madeBy: 'etlo',
  },
  { kind: 'unchecked', what: "Etlo couldn't run the connector." },
]

const told = {
  description:
    "Run this there to drop it: select drop('etlo_a'); drop publication x; Etlo couldn't run the connector.",
  statements: ["select drop('etlo_a');", 'drop publication x;'],
}

test('a deletion that dropped everything it made says nothing more', () => {
  expect(deletionLeftToast('Shop', [])).toBeNull()
})

test('a deletion that left a slot in the database shows the statements that drop it, to copy, and what it could not check', () => {
  expect(deletionLeftToast('Shop', left)).toEqual({
    title: "Deleted Shop, but Etlo couldn't drop all it made in its database",
    ...told,
  })
})

test("a deletion whose connector couldn't run to drop what it made says so, with no statements to copy", () => {
  const unchecked: LeftBehind[] = [{ kind: 'unchecked', what: "Etlo couldn't run the connector." }]

  expect(deletionLeftToast('Shop', unchecked)).toMatchObject({
    description: "Etlo couldn't run the connector.",
    statements: [],
  })
})

test('a save of the settings that dropped everything it made, or dropped nothing, says it saved', () => {
  expect(settingsSavedToast('Shop', [])).toEqual({
    kind: 'saved',
    title: 'Saved the settings of Shop. They apply from the next sync.',
  })
})

test('a save of the settings that left a slot in the database it read before shows the statements that drop it, to copy', () => {
  expect(settingsSavedToast('Shop', left)).toEqual({
    kind: 'left',
    title: "Saved the settings of Shop, but Etlo couldn't drop all it made in the database it read before",
    ...told,
  })
})
