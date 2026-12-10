import { expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

const SHARED = 'shared'

const TOP = ['http', 'startup', 'testing']

const ALLOWED: Record<string, string[]> = {
  auth: [],
  db: [],
  workspace: ['auth', 'db'],
  'connector-process': ['connector-side'],
  browser: ['auth', 'connector-side'],
  connectors: ['browser', 'connector-process', 'connector-side', 'workspace'],
  community: ['connectors', 'workspace'],
  sync: ['connector-process', 'db', 'workspace'],
  sources: ['auth', 'connector-process', 'connectors', 'sync', 'workspace'],
  models: ['db', 'workspace'],
  metrics: ['db', 'models', 'workspace'],
  dashboards: ['db', 'metrics', 'models', 'workspace'],
  lineage: ['dashboards', 'db', 'workspace'],
  query: ['db'],
  agent: ['auth', 'dashboards', 'db', 'query', 'sync', 'workspace', 'engine.ts'],
  mcp: ['auth', 'db', 'query', 'sync', 'workspace', 'engine.ts'],
}

const TYPES_ONLY: Record<string, string[]> = {
  agent: ['dashboards'],
}

const CONNECTOR_SIDE: string[] = ['shared/net.ts']

const EXCEPTIONS: Record<string, string> = {}

const src = import.meta.dir

const areaOf = (path: string) => path.split('/')[0] ?? path

const IMPORT = /(?:import|export)\s+(type\s+)?[^'"]*?from\s+'(\.[^']+)'|import\(\s*'(\.[^']+)'\s*\)/g

function importsTestHarness(from: string, text: string) {
  return [...text.matchAll(IMPORT)].some((match) => {
    const specifier = match[2] ?? match[3] ?? ''
    return relative(src, resolve(src, dirname(from), specifier)) === 'testing/harness.ts'
  })
}

function imports() {
  const found: { from: string; to: string; typeOnly: boolean }[] = []
  for (const from of new Glob('**/*.ts').scanSync(src)) {
    if (from.endsWith('.test.ts')) continue
    const text = readFileSync(resolve(src, from), 'utf8')
    if (importsTestHarness(from, text)) continue
    for (const match of text.matchAll(IMPORT)) {
      const specifier = match[2] ?? match[3] ?? ''
      const to = relative(src, resolve(src, dirname(from), specifier))
      if (to.startsWith('..')) continue
      found.push({ from, to, typeOnly: match[1] !== undefined })
    }
  }
  return found
}

function breach(from: string, to: string, typeOnly: boolean) {
  const fromArea = areaOf(from)
  const toArea = areaOf(to)
  if (fromArea === toArea) return null
  const exception = EXCEPTIONS[`${from} -> ${to}`]
  if (exception === 'type' && typeOnly) return null
  const atRoot = !from.includes('/')
  if (atRoot || TOP.includes(fromArea)) return null
  if (fromArea === SHARED) return `${from} is shared, so it imports only the other shared files`
  if (fromArea === 'connector-side') {
    return CONNECTOR_SIDE.includes(to) ? null : 'a connector process loads no other engine module (ADR 0002)'
  }
  const allowed = ALLOWED[fromArea]
  if (!allowed) return `${fromArea}/ is not in the layers; add it to ALLOWED`
  if (toArea === SHARED) return null
  if (TYPES_ONLY[fromArea]?.includes(toArea) && !typeOnly) {
    return `${fromArea}/ takes only types from ${toArea}/: write \`import type\`, and reach the rest through the facade (engine.ts)`
  }
  if (allowed.includes(toArea)) return null
  return `${fromArea}/ may import ${[...allowed, SHARED].join(', ')}`
}

test('each folder imports only the folders below it', () => {
  const breaches = imports().flatMap(({ from, to, typeOnly }) => {
    const reason = breach(from, to, typeOnly)
    return reason === null ? [] : [`${from} -> ${to}: ${reason}`]
  })
  expect(breaches).toEqual([])
})

test('a file in a subfolder of an area belongs to that area', () => {
  const from = 'agent/sign-ins/downloads.ts'
  expect(imports().some((edge) => edge.from === from)).toBe(true)
  expect(breach(from, 'engine.ts', false)).toBeNull()
  expect(breach(from, 'sync/sync-service.ts', false)).toBeNull()
  expect(breach(from, 'sources/lifecycle.ts', false)).toStartWith('agent/ may import')
  expect(breach('sync/sync-service.ts', from, false)).toStartWith('sync/ may import')
})

test('every folder of src/ has its place in the layers', () => {
  const folders = new Set<string>()
  for (const path of new Glob('*/**/*.ts').scanSync(src)) {
    if (path.endsWith('.test.ts') || importsTestHarness(path, readFileSync(resolve(src, path), 'utf8'))) {
      continue
    }
    folders.add(areaOf(path))
  }
  const placed = [...Object.keys(ALLOWED), ...TOP, SHARED, 'connector-side']
  expect([...folders].filter((folder) => !placed.includes(folder))).toEqual([])
})
