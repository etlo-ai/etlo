import { expect, test } from 'bun:test'
import { Glob } from 'bun'
import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'

const ROOT: Record<string, string[]> = {
  'duration.ts': [],
  'plurals.ts': [],
  'misfits.ts': [],
  'raw-json.ts': [],
  'numbers.ts': [],
  'timestamps.ts': ['duration.ts'],
  'column-types.ts': [],
  'columnar-wire.ts': ['column-types.ts', 'misfits.ts'],
  'columnar-records.ts': ['columnar-wire.ts', 'misfits.ts', 'raw-json.ts'],
  'columnar-builder.ts': ['column-types.ts', 'columnar-wire.ts', 'numbers.ts', 'timestamps.ts'],
  'connection-string.ts': [],
  'snapshot-days.ts': [],
  'table-entries.ts': [],
  'connection-test.ts': [],
  'redact.ts': [],
  'contract.ts': [
    'column-types.ts',
    'columnar-wire.ts',
    'connection-string.ts',
    'connection-test.ts',
    'redact.ts',
  ],
  'request.ts': ['contract.ts', 'duration.ts', 'redact.ts'],
  'connector.ts': ['contract.ts', 'redact.ts', 'request.ts'],
  'decimals.ts': ['connector.ts'],
  'column-type.ts': ['connector.ts'],
  'json-schema.ts': ['column-type.ts', 'connector.ts'],
  'normalize.ts': ['column-type.ts', 'connector.ts', 'misfits.ts'],
  'landed-names.ts': ['connector.ts', 'normalize.ts'],
  'session.ts': ['connection-test.ts', 'connector.ts'],
  'masking.ts': ['connector.ts'],
  'tunnel-settings.ts': ['connector.ts'],
  'shown-fields.ts': [],
  'database-moved.ts': [],
  'dial-stages.ts': ['connection-test.ts', 'connector.ts', 'declarative', 'tunnel-settings.ts'],
  'tls-settings.ts': ['connection-string.ts', 'connector.ts'],
  'tls-authorities.ts': [],
  'tls.ts': ['tls-authorities.ts', 'tls-settings.ts', 'tunnel-settings.ts'],
}

const TOP = [
  'testing.ts',
  'index.ts',
  'declarative-entry.ts',
  'community-entry.ts',
  'network.ts',
  'page-extraction.ts',
  'page-inspection.ts',
]

const FOLDERS: Record<string, string[]> = {
  declarative: [
    'connector.ts',
    'decimals.ts',
    'duration.ts',
    'json-schema.ts',
    'landed-names.ts',
    'misfits.ts',
    'normalize.ts',
    'numbers.ts',
    'plurals.ts',
    'timestamps.ts',
  ],
  community: ['declarative', 'connector.ts', 'plurals.ts'],
}

const src = import.meta.dir

const areaOf = (path: string) => path.split('/')[0] ?? path

const IMPORT = /(?:import|export)\s+[^'"]*?from\s+'(\.[^']+)'|import\(\s*'(\.[^']+)'\s*\)/g

function importsIn(from: string, text: string) {
  return [...text.matchAll(IMPORT)].map((match) => {
    const specifier = match[1] ?? match[2] ?? ''
    return relative(src, resolve(src, dirname(from), specifier))
  })
}

function imports() {
  const found: { from: string; to: string }[] = []
  for (const from of new Glob('**/*.ts').scanSync(src)) {
    if (from.endsWith('.test.ts')) continue
    for (const to of importsIn(from, readFileSync(resolve(src, from), 'utf8'))) {
      found.push({ from, to })
    }
  }
  return found
}

function breach(from: string, to: string) {
  const fromArea = areaOf(from)
  const toArea = areaOf(to)
  if (fromArea === toArea) return null
  if (TOP.includes(from)) return null
  const atRoot = !from.includes('/')
  const allowed = atRoot ? ROOT[from] : FOLDERS[fromArea]
  if (!allowed) return `${fromArea} is not in the layers; add it to ${atRoot ? 'ROOT or TOP' : 'FOLDERS'}`
  if (allowed.includes(toArea)) return null
  if (allowed.length === 0) return `${from} imports nothing of the SDK`
  return `${atRoot ? from : `${fromArea}/`} may import ${allowed.join(', ')}${atRoot ? '' : ' and itself'}`
}

test('each file imports only what lies below it', () => {
  const breaches = imports().flatMap(({ from, to }) => {
    const reason = breach(from, to)
    return reason === null ? [] : [`${from} -> ${to}: ${reason}`]
  })
  expect(breaches).toEqual([])
})

test('a type-only import counts, as an inline type specifier does', () => {
  const from = 'declarative/spec.ts'
  const typeOnly = importsIn(from, "import type { CommunityRecord } from '../community/formats.ts'\n")
  const inline = importsIn(
    from,
    "import { communityProblems, type CommunityRecord } from '../community/formats.ts'\n",
  )
  expect(typeOnly).toEqual(['community/formats.ts'])
  expect(inline).toEqual(['community/formats.ts'])
  expect(breach(from, 'community/formats.ts')).toStartWith('declarative/ may import')
})

test('the contract imports only the duration helper and the connection types, and the format and community read it', () => {
  expect(breach('contract.ts', 'connection-test.ts')).toBeNull()
  expect(breach('request.ts', 'duration.ts')).toBeNull()
  expect(breach('connector.ts', 'request.ts')).toBeNull()
  expect(breach('connector.ts', 'json-schema.ts')).toStartWith('connector.ts may import')
  expect(breach('connector.ts', 'declarative/spec.ts')).toStartWith('connector.ts may import')
  expect(breach('declarative/interpreter.ts', 'connector.ts')).toBeNull()
  expect(breach('declarative/interpreter.ts', 'session.ts')).toStartWith('declarative/ may import')
  expect(breach('community/checks.ts', 'declarative/spec.ts')).toBeNull()
  expect(breach('community/checks.ts', 'connector.ts')).toBeNull()
  expect(breach('session.ts', 'declarative/spec.ts')).toBe(
    'session.ts may import connection-test.ts, connector.ts',
  )
  expect(breach('testing.ts', 'declarative/paths.ts')).toBeNull()
  expect(breach('index.ts', 'community/formats.ts')).toBeNull()
})

test('every root file and every folder of src/ has its place in the layers', () => {
  const unplaced = new Set<string>()
  for (const path of new Glob('**/*.ts').scanSync(src)) {
    if (path.endsWith('.test.ts')) continue
    const area = areaOf(path)
    const placed = path.includes('/') ? area in FOLDERS : area in ROOT || TOP.includes(area)
    if (!placed) unplaced.add(area)
  }
  expect([...unplaced]).toEqual([])
})
