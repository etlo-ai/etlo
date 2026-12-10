import { parseArgs } from 'node:util'
import {
  bucketUrlFromEnv,
  connectorFolderIds,
  maintainerFromEnv,
  printProblems,
  publishConnector,
  readCommunityIndex,
  resolveCommunityId,
} from './maintainer.ts'

const { values, positionals } = parseArgs({
  options: {
    all: { type: 'boolean', default: false },
    author: { type: 'string' },
    connectors: { type: 'string' },
  },
  allowPositionals: true,
})
const id = positionals[0]
if ((!id && !values.all) || (id && values.all) || !values.connectors) {
  console.error('Usage: bun run publish <@author/slug|slug> | --all [--author <handle>] --connectors <dir>')
  process.exit(2)
}

const maintainer = maintainerFromEnv()
const bucketUrl = bucketUrlFromEnv()
const ids = id
  ? [resolveCommunityId(id, values.author)]
  : await connectorFolderIds(values.connectors, values.author)
const indexById = bucketUrl === null || ids.length <= 1 ? undefined : await readCommunityIndex(bucketUrl)
let refused = false
for (const each of ids) {
  const problems = await publishConnector(maintainer, bucketUrl, values.connectors, each, indexById)
  if (problems.length === 0) continue
  refused = true
  printProblems(each, problems, maintainer)
}
if (refused) process.exit(1)
