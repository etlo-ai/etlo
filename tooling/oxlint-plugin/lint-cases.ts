import { afterAll, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface LintCase {
  rule: string
  code: string
  ext?: 'ts' | 'tsx' | 'test.ts' | 'test.tsx'
  dir?: string
  options?: (file: string) => unknown
  files?: (file: string) => Record<string, string>
  says?: string
  hits: number
}

const here = fileURLToPath(new URL('.', import.meta.url))

const TITLE_CODE_CHARS = 120

function nameOf(index: number, item: LintCase) {
  const base = `case-${index}.${item.ext ?? 'ts'}`
  return item.dir ? `${item.dir}/${base}` : base
}

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [name, text] of Object.entries(files)) {
    const full = join(root, name)
    await mkdir(dirname(full), { recursive: true })
    await writeFile(full, text)
  }
}

function caseTitle(item: LintCase) {
  const options = item.options ? ` with ${JSON.stringify(item.options('this file'))}` : ''
  const code = item.code.replaceAll('\n', ' ')
  const shown =
    code.length > TITLE_CODE_CHARS ? `${code.slice(0, TITLE_CODE_CHARS)}… (${code.length} chars)` : code
  const location = item.dir ? `[${item.dir}] ` : ''
  return `${item.rule}: ${location}${shown}${options} → ${item.hits}`
}

export async function lintCases(cases: LintCase[], sharedFiles: Record<string, string> = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'etlo-lint-')))
  afterAll(() => rm(dir, { recursive: true, force: true }))
  await writeFiles(dir, sharedFiles)
  for (const [index, item] of cases.entries()) {
    const rel = nameOf(index, item)
    await writeFiles(dir, { [rel]: item.code, ...item.files?.(rel) })
  }
  const overrides = [...cases.entries()].map(([index, item]) => {
    const file = nameOf(index, item)
    const setting = item.options ? ['error', item.options(file)] : 'error'
    return { files: [file], rules: { [`etlo/${item.rule}`]: setting } }
  })
  const config = {
    jsPlugins: [join(here, 'index.ts')],
    categories: { correctness: 'off' },
    rules: {},
    overrides,
  }
  await writeFile(join(dir, 'oxlintrc.json'), JSON.stringify(config))
  const oxlint = join(here, '../../node_modules/.bin/oxlint')
  const run = Bun.spawn([oxlint, '-c', join(dir, 'oxlintrc.json'), '--format', 'json', dir], {
    stdout: 'pipe',
    cwd: dir,
  })
  const report = JSON.parse(await new Response(run.stdout).text()) as {
    diagnostics: { code: string; filename: string; message: string }[]
  }
  for (const [index, item] of cases.entries()) {
    test(caseTitle(item), () => {
      const file = join(dir, nameOf(index, item))
      const hits = report.diagnostics.filter(
        (d) => resolve(dir, d.filename) === file && d.code === `etlo(${item.rule})`,
      )
      expect(hits).toHaveLength(item.hits)
      for (const hit of hits) if (item.says !== undefined) expect(hit.message).toContain(item.says)
    })
  }
}
