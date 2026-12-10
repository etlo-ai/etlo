import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Mutant } from './ast.ts'
import {
  evaluateChangedGate,
  evaluateRatchet,
  filterIgnoredMutants,
  loadBaselines,
  parseBaselines,
} from './baselines.ts'
import { CURATED_TARGETS, DIFF_TARGETS } from './targets.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')

function makeMutant(overrides: Partial<Mutant> = {}): Mutant {
  return {
    id: 'packages/engine/src/shared/net.ts#1',
    file: 'packages/engine/src/shared/net.ts',
    kind: 'boundary',
    line: 10,
    col: 5,
    start: 100,
    end: 102,
    original: '<=',
    replacement: '<',
    lineText: 'for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {',
    ...overrides,
  }
}

describe('mutation baselines and ratchet enforcement', () => {
  test('enforces monotonic floors and prompts to tighten on improvements', () => {
    const baselines = parseBaselines({
      scores: {
        'a.ts': 80,
        'b.ts': 70,
        'c.ts': 99,
      },
      ignored: [],
    })

    const regressed = evaluateRatchet(
      [
        { file: 'a.ts', scorePct: 79.9 },
        { file: 'b.ts', scorePct: 74.3 },
        { file: 'c.ts', scorePct: 100 },
      ],
      baselines,
    )

    expect(regressed.passed).toBe(false)
    expect(regressed.regressions).toEqual([{ file: 'a.ts', floorPct: 80, actualPct: 79.9 }])
    expect(regressed.improvements).toEqual([
      { file: 'b.ts', floorPct: 70, actualPct: 74.3, suggestedFloorPct: 74 },
      { file: 'c.ts', floorPct: 99, actualPct: 100, suggestedFloorPct: 100 },
    ])

    const passing = evaluateRatchet(
      [
        { file: 'a.ts', scorePct: 80 },
        { file: 'b.ts', scorePct: 71.5 },
        { file: 'untracked.ts', scorePct: 10 },
      ],
      baselines,
    )
    expect(passing.passed).toBe(true)
    expect(passing.regressions).toEqual([])
    expect(passing.improvements).toEqual([])
  })

  test('evaluateChangedGate enforces zero critical security/durability survivors and baseline floors without blocking equivalent fast-path survivors', () => {
    const baselines = parseBaselines({
      scores: { 'packages/engine/src/auth/fast-session.ts': 84 },
      ignored: [],
    })

    const criticalFail = evaluateChangedGate(
      [
        {
          file: 'packages/engine/src/auth/fast-session.ts',
          scorePct: 95,
          survivors: [makeMutant({ kind: 'security-bypass-call' })],
        },
      ],
      baselines,
    )
    expect(criticalFail.passed).toBe(false)
    expect(criticalFail.criticalSurvivors).toHaveLength(1)

    const floorFail = evaluateChangedGate(
      [
        {
          file: 'packages/engine/src/auth/fast-session.ts',
          scorePct: 80,
          survivors: [makeMutant({ kind: 'if-false' })],
        },
      ],
      baselines,
    )
    expect(floorFail.passed).toBe(false)
    expect(floorFail.ratchet.regressions).toHaveLength(1)

    const cleanPass = evaluateChangedGate(
      [
        {
          file: 'packages/engine/src/auth/fast-session.ts',
          scorePct: 86,
          survivors: [makeMutant({ kind: 'if-false' })],
        },
      ],
      baselines,
    )
    expect(cleanPass.passed).toBe(true)
    expect(cleanPass.criticalSurvivors).toEqual([])
  })

  test('filters verified equivalent mutants and requires a concrete suppression reason', () => {
    const baselines = parseBaselines({
      scores: { 'packages/engine/src/shared/net.ts': 87 },
      ignored: [
        {
          file: 'packages/engine/src/shared/net.ts',
          kind: 'boundary',
          original: '<=',
          replacement: '<',
          lineText: 'for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {',
          reason: 'Hop 0 is the initial fetch and hop === MAX_REDIRECTS throws before redirecting again.',
        },
      ],
    })

    const m1 = makeMutant()
    const m2 = makeMutant({
      id: 'packages/engine/src/shared/net.ts#2',
      kind: 'equality',
      original: '===',
      replacement: '!==',
    })
    const filtered = filterIgnoredMutants([m1, m2], baselines.ignored)

    expect(filtered.active).toEqual([m2])
    expect(filtered.ignored).toHaveLength(1)
    expect(filtered.ignored[0]?.mutant).toEqual(m1)
    expect(filtered.ignored[0]?.reason).toContain('MAX_REDIRECTS')

    expect(() =>
      parseBaselines({
        scores: {},
        ignored: [
          {
            file: 'a.ts',
            kind: 'boundary',
            original: '<',
            replacement: '<=',
            lineText: 'if (a < b)',
            reason: '   ',
          },
        ],
      }),
    ).toThrow(/reason/)

    expect(() => parseBaselines({ scores: { 'a.ts': 105 }, ignored: [] })).toThrow(/between 0 and 100/)
  })

  test('checked-in baselines.json and CURATED_TARGETS reference existing files and tests', () => {
    const baselines = loadBaselines()
    const missingBaselineFiles = Object.keys(baselines.scores).filter(
      (file) => !existsSync(resolve(REPO_ROOT, file)),
    )
    expect(missingBaselineFiles).toEqual([])

    const missingTargetFiles: string[] = []
    for (const target of [...CURATED_TARGETS, ...DIFF_TARGETS]) {
      if (!existsSync(resolve(REPO_ROOT, target.file))) missingTargetFiles.push(target.file)
      for (const testFile of [...target.stage1, ...target.stage2]) {
        if (!existsSync(resolve(REPO_ROOT, testFile))) missingTargetFiles.push(testFile)
      }
    }
    for (const target of CURATED_TARGETS) {
      expect(baselines.scores[target.file]).toBeDefined()
    }
    expect(missingTargetFiles).toEqual([])
  })
})
