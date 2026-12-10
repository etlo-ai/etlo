import { parseArgs } from 'node:util'
import { maintainerFromEnv, printProblems, resolveCommunityId, unpublishConnector } from './maintainer.ts'

const { values, positionals } = parseArgs({
  options: { author: { type: 'string' } },
  allowPositionals: true,
})
const raw = positionals[0]
if (!raw || positionals.length > 1) {
  console.error('Usage: bun run unpublish <@author/slug|slug> [--author <handle>]')
  process.exit(2)
}

const id = resolveCommunityId(raw, values.author)
const maintainer = maintainerFromEnv()
const problems = await unpublishConnector(maintainer, id)
if (problems.length > 0) {
  printProblems(id, problems, maintainer)
  process.exit(1)
}
