import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyPartitionArgs, discoverTestFiles, parsePartitionSpec, selectPartition } from './test-partition'

test('parsePartitionSpec accepts 1-based index/total pairs and rejects invalid specs', () => {
  expect(parsePartitionSpec('1/4')).toEqual({ index: 1, total: 4 })
  expect(parsePartitionSpec('4/4')).toEqual({ index: 4, total: 4 })
  expect(() => parsePartitionSpec('0/4')).toThrow()
  expect(() => parsePartitionSpec('5/4')).toThrow()
  expect(() => parsePartitionSpec('1/0')).toThrow()
  expect(() => parsePartitionSpec('abc')).toThrow()
})

test('selectPartition splits every file into disjoint balanced partitions', () => {
  const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts', 'e.test.ts', 'f.test.ts']
  const weights: Record<string, number> = {
    'a.test.ts': 100,
    'b.test.ts': 90,
    'c.test.ts': 50,
    'd.test.ts': 40,
    'e.test.ts': 30,
    'f.test.ts': 20,
  }
  const all: string[] = []
  for (let index = 1; index <= 3; index++) {
    const part = selectPartition(files, { index, total: 3 }, (file) => weights[file] ?? 1)
    all.push(...part)
  }
  expect(all.sort()).toEqual(files)
})

test('discoverTestFiles respects path-ignore-patterns and applyPartitionArgs splits cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'etlo-partition-test-'))
  try {
    mkdirSync(join(root, 'packages/engine/src/sync'), { recursive: true })
    mkdirSync(join(root, 'packages/engine/scripts/agent-scenarios'), { recursive: true })
    writeFileSync(join(root, 'packages/engine/src/sync/a.test.ts'), 'x'.repeat(200))
    writeFileSync(join(root, 'packages/engine/src/sync/b.test.ts'), 'x'.repeat(100))
    writeFileSync(join(root, 'packages/engine/src/sync/c.live.test.ts'), 'x'.repeat(50))
    writeFileSync(join(root, 'packages/engine/src/sync/d.budget.test.ts'), 'x'.repeat(50))
    writeFileSync(join(root, 'packages/engine/scripts/agent-scenarios/e.test.ts'), 'x'.repeat(50))
    writeFileSync(join(root, 'packages/engine/src/sync/helper.ts'), 'export const x = 1')

    const ignore = ['**/*.live.test.ts', '**/*.budget.test.ts', '**/agent-scenarios/**']
    expect(discoverTestFiles(['packages'], ignore, root)).toEqual([
      'packages/engine/src/sync/a.test.ts',
      'packages/engine/src/sync/b.test.ts',
    ])

    const base = ignore.map((pattern) => `--path-ignore-patterns=${pattern}`)
    const part1 = applyPartitionArgs(['--partition=1/2', ...base, 'packages'], root).filter(
      (arg) => !arg.startsWith('-'),
    )
    const part2 = applyPartitionArgs(['--partition=2/2', ...base, 'packages'], root).filter(
      (arg) => !arg.startsWith('-'),
    )
    expect([...part1, ...part2].sort()).toEqual([
      'packages/engine/src/sync/a.test.ts',
      'packages/engine/src/sync/b.test.ts',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
