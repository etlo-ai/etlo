import { expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const here = import.meta.dir
const engineSrc = dirname(dirname(here))
const transpiler = new Bun.Transpiler({ loader: 'ts' })

const TEST_HELPERS = /(\.test|-fixtures|fakes|\/fake)\.ts$/

async function loadedFrom(entries: string[]) {
  const files = new Set<string>()
  const packages = new Set<string>()
  const pending = [...entries]
  while (pending.length > 0) {
    const file = pending.pop()!
    if (files.has(file)) continue
    files.add(file)
    for (const { path } of transpiler.scanImports(await Bun.file(file).text())) {
      if (!path.startsWith('.')) packages.add(path)
      else if (path.endsWith('.ts')) pending.push(Bun.resolveSync(path, dirname(file)))
    }
  }
  return { files: [...files].map((file) => relative(engineSrc, file)), packages: [...packages] }
}

test("the sign-ins' modules run without the engine: none of them loads engine.ts", async () => {
  const modules = (readdirSync(here, { recursive: true }) as string[])
    .filter((name) => name.endsWith('.ts') && !TEST_HELPERS.test(`/${name}`))
    .map((name) => join(here, name))

  const { files } = await loadedFrom(modules)

  expect(modules.length).toBeGreaterThan(10)
  expect(files).not.toContain('engine.ts')
})

test("the settings' schema in providers.ts names the sign-ins and throws NoSignIns without loading the CLIs' code", async () => {
  const { files, packages } = await loadedFrom([join(engineSrc, 'agent', 'providers.ts')])

  expect(files.filter((file) => file.startsWith('agent/sign-ins/'))).toEqual(['agent/sign-ins/manifest.ts'])
  expect(packages).not.toContain('@anthropic-ai/claude-agent-sdk')
})
