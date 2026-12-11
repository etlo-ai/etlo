import { jest, setSystemTime } from 'bun:test'

export { expect, jest, mock, setSystemTime, spyOn } from 'bun:test'

type HookFn = () => unknown

interface Suite {
  name: string
  parent: Suite | null
  beforeAll: HookFn[]
  afterAll: HookFn[]
  beforeEach: HookFn[]
  afterEach: HookFn[]
  children: (Suite | RegisteredTest)[]
}

export interface RegisteredTest {
  kind: 'test'
  index: number
  name: string
  fn: HookFn
  suite: Suite
  skip: boolean
  failing: boolean
}

const rootSuite: Suite = {
  name: '',
  parent: null,
  beforeAll: [],
  afterAll: [],
  beforeEach: [],
  afterEach: [],
  children: [],
}

let currentSuite: Suite = rootSuite
export const registeredTests: RegisteredTest[] = []

function formatEachName(template: string, row: unknown): string {
  const args = Array.isArray(row) ? row : [row]
  let index = 0
  return template.replace(/%[sdifjoOp%]/g, (token) => {
    if (token === '%%') return '%'
    const val = args[index++]
    return token === '%j' ? JSON.stringify(val) : String(val)
  })
}

function suitePath(suite: Suite | null): string[] {
  const names: string[] = []
  let cursor = suite
  while (cursor && cursor.parent) {
    names.unshift(cursor.name)
    cursor = cursor.parent
  }
  return names
}

function registerSuite(name: string, fn: () => void, skip = false): void {
  const suite: Suite = {
    name,
    parent: currentSuite,
    beforeAll: [],
    afterAll: [],
    beforeEach: [],
    afterEach: [],
    children: [],
  }
  currentSuite.children.push(suite)
  if (skip) return
  const previous = currentSuite
  currentSuite = suite
  try {
    fn()
  } finally {
    currentSuite = previous
  }
}

function registerTest(
  name: string,
  fn: HookFn | undefined,
  options: { skip?: boolean; failing?: boolean } = {},
): void {
  const fullName = suitePath(currentSuite).concat(name).join(' > ')
  const entry: RegisteredTest = {
    kind: 'test',
    index: registeredTests.length,
    name: fullName,
    fn: fn ?? (() => undefined),
    suite: currentSuite,
    skip: options.skip ?? !fn,
    failing: options.failing ?? false,
  }
  currentSuite.children.push(entry)
  registeredTests.push(entry)
}

interface DescribeApi {
  (name: string, fn: () => void): void
  skip: (name: string, fn: () => void) => void
  todo: (name: string) => void
  only: (name: string, fn: () => void) => void
  each: (rows: readonly unknown[]) => (name: string, fn: (...args: unknown[]) => void) => void
}

interface TestApi {
  (name: string, fn?: HookFn): void
  skip: (name: string, fn?: HookFn) => void
  todo: (name: string) => void
  only: (name: string, fn?: HookFn) => void
  failing: (name: string, fn?: HookFn) => void
  each: (rows: readonly unknown[]) => (name: string, fn: (...args: unknown[]) => unknown) => void
}

export const describe: DescribeApi = Object.assign(
  (name: string, fn: () => void) => registerSuite(name, fn, false),
  {
    skip: (name: string, fn: () => void) => registerSuite(name, fn, true),
    todo: () => undefined,
    only: (name: string, fn: () => void) => registerSuite(name, fn, false),
    each: (rows: readonly unknown[]) => (name: string, fn: (...args: unknown[]) => void) => {
      for (const row of rows) {
        const args = Array.isArray(row) ? row : [row]
        registerSuite(formatEachName(name, row), () => fn(...args), false)
      }
    },
  },
)

function createTestApi(): TestApi {
  return Object.assign((name: string, fn?: HookFn) => registerTest(name, fn), {
    skip: (name: string, fn?: HookFn) => registerTest(name, fn, { skip: true }),
    todo: (name: string) => registerTest(name, undefined, { skip: true }),
    only: (name: string, fn?: HookFn) => registerTest(name, fn),
    failing: (name: string, fn?: HookFn) => registerTest(name, fn, { failing: true }),
    each: (rows: readonly unknown[]) => (name: string, fn: (...args: unknown[]) => unknown) => {
      for (const row of rows) {
        const args = Array.isArray(row) ? row : [row]
        registerTest(formatEachName(name, row), () => fn(...args))
      }
    },
  })
}

export const test: TestApi = createTestApi()

export const it: TestApi = createTestApi()

export function beforeAll(fn: HookFn): void {
  currentSuite.beforeAll.push(fn)
}

export function afterAll(fn: HookFn): void {
  currentSuite.afterAll.push(fn)
}

export function beforeEach(fn: HookFn): void {
  currentSuite.beforeEach.push(fn)
}

export function afterEach(fn: HookFn): void {
  currentSuite.afterEach.push(fn)
}

function suiteChain(suite: Suite): Suite[] {
  const chain: Suite[] = []
  let cursor: Suite | null = suite
  while (cursor) {
    chain.unshift(cursor)
    cursor = cursor.parent
  }
  return chain
}

const zoneAtStart = Intl.DateTimeFormat().resolvedOptions().timeZone
const zoneVariableAtStart = process.env.TZ
const fetchAtStart = globalThis.fetch

function resetGlobals(): void {
  if (jest.isFakeTimers()) jest.useRealTimers()
  setSystemTime()
  if (process.env.TZ !== zoneVariableAtStart && process.env.TZ !== zoneAtStart) process.env.TZ = zoneAtStart
  if (globalThis.fetch !== fetchAtStart) globalThis.fetch = fetchAtStart
}

const ranBeforeAll = new Set<Suite>()

export async function runAllBeforeAlls(): Promise<void> {
  async function walk(suite: Suite): Promise<void> {
    if (!ranBeforeAll.has(suite)) {
      ranBeforeAll.add(suite)
      for (const hook of suite.beforeAll) await hook()
    }
    for (const child of suite.children) {
      if (!('kind' in child)) await walk(child)
    }
  }
  await walk(rootSuite)
}

async function runBody(entry: RegisteredTest): Promise<void> {
  if (!entry.failing) {
    await entry.fn()
    return
  }
  let innerThrew = false
  try {
    await entry.fn()
  } catch {
    innerThrew = true
  }
  if (!innerThrew) throw new Error(`Expected failing test "${entry.name}" to fail`)
}

async function runAfterEachChain(chain: readonly Suite[]): Promise<unknown> {
  let firstError: unknown = undefined
  let hadError = false
  for (let i = chain.length - 1; i >= 0; i--) {
    const suite = chain[i]
    if (!suite) continue
    for (const hook of suite.afterEach) {
      try {
        await hook()
      } catch (cleanupErr) {
        if (!hadError) {
          hadError = true
          firstError = cleanupErr
        }
      }
    }
  }
  return hadError ? firstError : undefined
}

export async function runSingleTest(entry: RegisteredTest): Promise<void> {
  if (entry.skip) return
  const chain = suiteChain(entry.suite)
  resetGlobals()
  let testErr: unknown = undefined
  let threw = false
  let activeMutant: unknown = 0
  try {
    for (const suite of chain) {
      for (const hook of suite.beforeEach) await hook()
    }
    await runBody(entry)
  } catch (err) {
    threw = true
    testErr = err
  } finally {
    const globals = globalThis as Record<string, unknown>
    activeMutant = globals.__ETLO_M__
    globals.__ETLO_M__ = 0
    const cleanupErr = await runAfterEachChain(chain)
    globals.__ETLO_M__ = activeMutant
    if (!threw && cleanupErr !== undefined) {
      threw = true
      testErr = cleanupErr
    }
    resetGlobals()
  }
  if (threw) throw testErr
}

export async function runAllAfterAlls(): Promise<void> {
  async function walk(suite: Suite): Promise<void> {
    for (const child of suite.children) {
      if (!('kind' in child)) await walk(child)
    }
    for (const hook of suite.afterAll) {
      try {
        await hook()
      } catch {
        continue
      }
    }
  }
  await walk(rootSuite)
}
