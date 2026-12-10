import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { DECISIONS, SPACING_LADDER, TIE_BREAKER } from '~/features/specimen/design-decisions'
import { specimenTabOf } from '~/features/specimen/specimen-store'

const DESIGN_URL = new URL('../../../DESIGN.md', import.meta.url)

function tenDecisionsSection(design: string) {
  const start = design.indexOf('## The ten decisions')
  return design.slice(start, design.indexOf('\n## ', start + 1))
}

test('the specimen holds all ten numbered decisions and matches DESIGN.md when present', () => {
  expect(DECISIONS.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  if (!existsSync(DESIGN_URL)) return
  const section = tenDecisionsSection(readFileSync(DESIGN_URL, 'utf8'))
  const written = [...section.matchAll(/^(\d+)\. \*\*(.+?)\.\*\* (.+)$/gm)].map(
    ([, number, name, rule]) => `${number} | ${name} | ${rule}`,
  )
  expect(written).toHaveLength(10)
  expect(DECISIONS.map(({ number, name, rule }) => `${number} | ${name} | ${rule}`)).toEqual(written)
  expect(section).toContain(`**${TIE_BREAKER.name}:** ${TIE_BREAKER.rule}`)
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
