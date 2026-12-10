import type { Engine } from '../engine.ts'
import { allConnectors } from '../testing/connectors.ts'
import { openTestEngine, owner, until, workspaceOf } from '../testing/harness.ts'

export const limits = {
  graceMs: 100,
  stallAfterMs: 400,
  checkEveryMs: 10,
  memoryBytes: 256 * 1024 * 1024,
  memoryCheckEveryMs: 25,
  testTimeMs: 500,
}

export const withoutStalls = { stallAfterMs: 60_000 }

export async function open(overrides: Partial<typeof limits> = {}) {
  const engine = await openTestEngine({
    blank: false,
    connectors: allConnectors,
    limits: { ...limits, ...overrides },
    subprocess: true,
  })
  for (const id of ['spinning', 'crashing', 'hungry']) {
    await workspaceOf(engine).saveSource({ id, name: id, connector: `test_${id}`, config: {} })
  }
  return engine
}

export async function untilReading(engine: Engine, sourceId: string) {
  await until(
    async () => (await engine.sourceStatuses(owner)).find((s) => s.id === sourceId)?.progress?.records ?? 0,
    (records) => records > 0,
  )
}
