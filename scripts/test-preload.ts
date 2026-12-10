import { beforeEach, jest, setSystemTime } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { RUN_FOLDER_VARIABLE } from './test-runs'

const runFolder = process.env[RUN_FOLDER_VARIABLE]
if (runFolder && process.env.TMPDIR === runFolder) {
  const workerTmp = join(runFolder, `w-${process.pid}`)
  mkdirSync(workerTmp, { recursive: true })
  process.env.TMPDIR = workerTmp
}

const zoneAtStart = Intl.DateTimeFormat().resolvedOptions().timeZone
const zoneVariableAtStart = process.env.TZ
const fetchAtStart = globalThis.fetch

// Claude Agent SDK: writes NoDefaultCurrentDirectoryInExePath on import and CLAUDE_AGENT_SDK_VERSION on query(); Bun: test suites may bracket NO_PROXY in beforeAll/afterAll.
const SHARED_ENV_KEYS = new Set([
  'TZ',
  'CLAUDE_AGENT_SDK_VERSION',
  'NoDefaultCurrentDirectoryInExePath',
  'NO_PROXY',
  'no_proxy',
])

let envBeforeTest: Map<string, string | undefined> | undefined

interface ChildNodeLike {
  id?: string
  remove: () => void
}

interface DocumentBodyLike {
  childNodes: ArrayLike<ChildNodeLike>
}

// Recharts: mounts one shared hidden measurement span on document.body and reuses it across renders.
const SHARED_BODY_NODE_IDS = new Set(['recharts_measurement_span'])

function documentBody(): DocumentBodyLike | undefined {
  const doc = (globalThis as { document?: { body?: DocumentBodyLike } }).document
  return doc?.body
}

function restoreLeakedEnv() {
  const snapshot = envBeforeTest
  if (!snapshot) {
    envBeforeTest = new Map(Object.entries(process.env))
    return undefined
  }
  const changed: string[] = []
  for (const key of Object.keys(process.env)) {
    if (SHARED_ENV_KEYS.has(key)) continue
    if (!snapshot.has(key)) {
      changed.push(key)
      delete process.env[key]
    } else if (process.env[key] !== snapshot.get(key)) {
      changed.push(key)
      process.env[key] = snapshot.get(key)
    }
  }
  for (const [key, value] of snapshot) {
    if (SHARED_ENV_KEYS.has(key)) continue
    if (!(key in process.env)) {
      changed.push(key)
      process.env[key] = value
    }
  }
  if (changed.length === 0) return undefined
  envBeforeTest = new Map(Object.entries(process.env))
  return `The previous test mutated process.env (${changed.sort().join(', ')}) without restoring it in afterEach or onCleanup.`
}

function clearLeakedBodyNodes() {
  const body = documentBody()
  if (!body) return undefined
  const leaked = Array.from(body.childNodes).filter(
    (node) => node.id === undefined || !SHARED_BODY_NODE_IDS.has(node.id),
  )
  if (leaked.length === 0) return undefined
  for (const node of leaked) node.remove()
  return `The previous test left ${leaked.length} ${leaked.length === 1 ? 'node' : 'nodes'} in document.body; remove mounted DOM nodes from an afterEach hook.`
}

function putBackWhatEveryTestStartsFrom() {
  if (jest.isFakeTimers()) jest.useRealTimers()
  setSystemTime()
  if (process.env.TZ !== zoneVariableAtStart && process.env.TZ !== zoneAtStart) process.env.TZ = zoneAtStart
  if (globalThis.fetch !== fetchAtStart) globalThis.fetch = fetchAtStart
  const errors = [restoreLeakedEnv(), clearLeakedBodyNodes()].filter((message) => message !== undefined)
  if (errors.length > 0) throw new Error(errors.join('\n'))
}

beforeEach(putBackWhatEveryTestStartsFrom)
