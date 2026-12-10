import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const here = import.meta.dir
const engineSrc = dirname(here)
const transpiler = new Bun.Transpiler({ loader: 'ts' })

function ownModules() {
  return readdirSync(here)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(here, name))
}

async function loadedFrom(entries: string[]) {
  const files = new Set<string>()
  const packages = new Set<string>()
  const pending = [...entries]
  while (pending.length > 0) {
    const file = pending.pop()!
    if (files.has(file)) continue
    files.add(file)
    const source = await Bun.file(file).text()
    for (const { path } of transpiler.scanImports(source)) {
      if (!path.startsWith('.')) packages.add(path)
      else if (path.endsWith('.ts')) pending.push(Bun.resolveSync(path, dirname(file)))
    }
  }
  return { files, packages }
}

async function sdkImportsOf(file: string) {
  const code = transpiler.transformSync(await Bun.file(file).text())
  const imports = code.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']@etlo\/connector-sdk["']/g)
  return [...imports].flatMap(([, names]) => names!.split(',').map((name) => name.trim().split(/\s+/)[0]!))
}

test("the connector side loads none of the engine's storage, server or agent modules", async () => {
  const { files, packages } = await loadedFrom(ownModules())

  const outside = [...files]
    .map((file) => relative(engineSrc, file))
    .filter((file) => !file.startsWith('connector-side/'))
  expect(outside.sort()).toEqual(['shared/net.ts'])
  expect([...packages].sort()).toEqual([
    '@etlo/connector-sdk',
    '@etlo/connector-sdk/declarative',
    '@etlo/connector-sdk/network',
    '@etlo/connectors',
    'node:crypto',
    'node:dns/promises',
    'node:fs',
    'node:net',
    'node:stream',
    'ssh2',
  ])
})

test('no engine module runs a connector in its own process', async () => {
  const entries = ['startup/engine-process.ts', 'index.ts'].map((name) => join(engineSrc, name))
  const { files } = await loadedFrom(entries)

  const loaded = [...files].map((file) => relative(engineSrc, file))
  expect(loaded).not.toContain('connector-side/session-from-start.ts')
  expect(loaded).not.toContain('connector-side/connector-process.ts')
  expect(loaded).not.toContain('testing/harness.ts')
  const running = new Set(['connectorFromSpec', 'localSession', 'testConnector'])
  const runners: string[] = []
  for (const file of files) {
    const imported = await sdkImportsOf(file)
    const runs = imported.filter((name) => running.has(name))
    if (runs.length > 0) runners.push(`${relative(engineSrc, file)}: ${runs.join(', ')}`)
  }
  expect(runners).toEqual([])
})
