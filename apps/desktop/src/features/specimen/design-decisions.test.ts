import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { DECISIONS, SPACING_LADDER, TIE_BREAKER } from '~/features/specimen/design-decisions'
import { specimenTabOf } from '~/features/specimen/specimen-store'

const DESIGN = readFileSync(new URL('../../../DESIGN.md', import.meta.url), 'utf8')

function tenDecisionsSection() {
  const start = DESIGN.indexOf('## The ten decisions')
  return DESIGN.slice(start, DESIGN.indexOf('\n## ', start + 1))
}

test('the specimen shows the ten decisions in DESIGN.md’s own words', () => {
  const written = [...tenDecisionsSection().matchAll(/^(\d+)\. \*\*(.+?)\.\*\* (.+)$/gm)].map(
    ([, number, name, rule]) => `${number} | ${name} | ${rule}`,
  )
  expect(written).toHaveLength(10)
  expect(DECISIONS.map(({ number, name, rule }) => `${number} | ${name} | ${rule}`)).toEqual(written)
})

test('the specimen’s tie-breaker is DESIGN.md’s', () => {
  expect(tenDecisionsSection()).toContain(`**${TIE_BREAKER.name}:** ${TIE_BREAKER.rule}`)
})

test('the ladder drawn under decision 3 is the one its rule spells out', () => {
  const spelled = SPACING_LADDER.map(({ px, job }) => `${px} ${job}`).join(', ')
  expect(DECISIONS.find((decision) => decision.number === 3)?.rule).toBe(`${spelled}.`)
})

test('a bare or unknown specimen link opens the decisions', () => {
  expect(specimenTabOf(null)).toBe('decisions')
  expect(specimenTabOf('')).toBe('decisions')
  expect(specimenTabOf('nope')).toBe('decisions')
  expect(specimenTabOf('pages')).toBe('pages')
  expect(specimenTabOf('components')).toBe('components')
})
