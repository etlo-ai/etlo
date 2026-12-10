import { plugin } from 'bun'
import { readFileSync } from 'node:fs'

type BunLoader = 'ts' | 'tsx' | 'js' | 'jsx'

function loaderFor(path: string): BunLoader {
  if (path.endsWith('.tsx')) return 'tsx'
  if (path.endsWith('.jsx')) return 'jsx'
  if (path.endsWith('.js')) return 'js'
  return 'ts'
}

const suffix = process.env.MUTANT_TARGET_SUFFIX
const codePath = process.env.MUTANT_CODE_PATH

if (suffix && codePath) {
  const mutatedContents = readFileSync(codePath, 'utf8')
  const normalized = suffix.replaceAll('\\', '/')
  const escaped = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const filter = new RegExp(`(?:^|/)${escaped}$`)
  const loader = loaderFor(normalized)
  plugin({
    name: 'etlo-ast-mutator',
    setup(build) {
      build.onLoad({ filter }, () => ({
        contents: mutatedContents,
        loader,
      }))
    },
  })
}
