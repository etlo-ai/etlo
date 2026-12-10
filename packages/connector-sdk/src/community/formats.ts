import { z } from 'zod'
import {
  parseConnectorSpec,
  scriptsNamed,
  type ConnectorSpec,
  type NamedScript,
  type SpecFacts,
  type SpecProblem,
} from '../declarative/interpreter.ts'
import { communityProblems } from './checks.ts'
import { COMMUNITY_ID_PATTERN, nextPatch, parseCommunityId } from './id.ts'
import { CONNECTOR_CATEGORIES } from '../declarative/spec.ts'
import {
  sameSnapshot,
  tableChangeProblemsWithCurrent,
  tableSnapshot,
  tableSnapshotSchema,
  type TableSnapshot,
} from './table-changes.ts'

const sourceMaterialSchema = z.discriminatedUnion('type', [
  z
    .object({ type: z.literal('docs'), url: z.url().describe('Where the docs are.') })
    .describe("The API's own documentation."),
  z
    .object({ type: z.literal('erd'), url: z.url().describe('Where the diagram is.') })
    .describe('An entity-relationship diagram the tables were modelled on, e.g. a published schema diagram.'),
])

const checkedSchema = z.strictObject({
  against: z
    .enum(['none', 'mock', 'real'])
    .describe('What the exercise ran against: a mock written from the docs, a real account, or nothing yet.'),
  date: z.iso.date().describe('The day of the run, YYYY-MM-DD.'),
  empty: z
    .array(z.string().min(1))
    .nonempty()
    .optional()
    .describe('Streams that returned no records when exercised against a real account.'),
})

const communityRecordSchema = z.strictObject({
  sourceMaterial: z.array(sourceMaterialSchema).describe('What the connector was built from.'),
  checked: checkedSchema.optional().describe('What the connector was last exercised against, and when.'),
})

export type CommunityRecord = z.infer<typeof communityRecordSchema>

const communityIndexEntrySchema = z.object({
  id: z.string().regex(COMMUNITY_ID_PATTERN, 'author-scoped id, e.g. @etlo/github'),
  name: z.string().min(1),
  version: z.string().min(1),
  category: z.enum(CONNECTOR_CATEGORIES).nullable(),
  transport: z.enum(['http', 'browser']).optional(),
  description: z.string(),
  publishedAt: z.iso.datetime().describe('When this version was published.'),
})

const communityIndexSchema = z.object({
  connectors: z.array(communityIndexEntrySchema).describe('Every connector the community holds, by id.'),
})

export type CommunityIndexEntry = z.infer<typeof communityIndexEntrySchema>

export type CommunityIndex = z.infer<typeof communityIndexSchema>

export function parseCommunityRecord(
  input: unknown,
): { record: CommunityRecord } | { problems: SpecProblem[] } {
  const parsed = communityRecordSchema.safeParse(input)
  if (parsed.success) return { record: parsed.data }
  return { problems: problemsOf(parsed.error, 'record') }
}

export function parseCommunityIndex(input: unknown): { index: CommunityIndex } | { problems: SpecProblem[] } {
  const parsed = communityIndexSchema.safeParse(input)
  if (parsed.success) return { index: parsed.data }
  return { problems: problemsOf(parsed.error, 'index') }
}

function problemsOf(error: z.ZodError, whole: string): SpecProblem[] {
  return error.issues.map((issue) => {
    const path = issue.path.map((key) => (typeof key === 'number' ? key : String(key)))
    return { path, message: `${path.join('.') || whole}: ${issue.message}` }
  })
}

import {
  COMMUNITY_PREFIX,
  HANDLES_PREFIX,
  baseUrlOf,
  communityHandleKey,
  communityKeys,
  versionIsNewer,
  versionParts,
} from './keys.ts'

export { COMMUNITY_PREFIX, HANDLES_PREFIX, baseUrlOf, communityHandleKey, communityKeys, versionIsNewer }

export interface HeldConnector {
  version: string
  tables: TableSnapshot['tables']
}

export interface AcceptedPublication {
  spec: ConnectorSpec
  facts: SpecFacts
  raw: unknown
  record: CommunityRecord
  tables: TableSnapshot
}

const publicationSchema = z.object({
  spec: z.unknown(),
  record: z.unknown(),
  tables: z.unknown(),
})

const problem = (path: SpecProblem['path'], message: string): SpecProblem => ({ path, message })

export function checkPublication(
  id: string,
  input: unknown,
  held: HeldConnector | null,
): { accepted: AcceptedPublication } | { problems: SpecProblem[] } {
  const parsedId = parseCommunityId(id)
  if (!parsedId) {
    return { problems: [problem(['id'], `Community id "${id}" must be @author/slug, e.g. @etlo/github`)] }
  }
  const shape = publicationSchema.safeParse(input)
  if (!shape.success) return { problems: problemsOf(shape.error, 'publication') }
  const scripts = scriptsNamed(shape.data.spec)
  if (scripts.length > 0) return { problems: scripts.map(scriptRefusal) }
  const parsedSpec = parseConnectorSpec(shape.data.spec)
  const parsedRecord = parseCommunityRecord(shape.data.record)
  const parsedTables = tableSnapshotSchema.safeParse(shape.data.tables)
  const problems: SpecProblem[] = [
    ...('problems' in parsedSpec ? parsedSpec.problems.map((p) => inFile('spec', 'connector.json', p)) : []),
    ...('problems' in parsedRecord
      ? parsedRecord.problems.map((p) => inFile('record', 'community.json', p))
      : []),
    ...(parsedTables.success
      ? []
      : problemsOf(parsedTables.error, 'tables').map((p) => inFile('tables', 'tables.json', p))),
  ]
  if (!('spec' in parsedSpec) || !('record' in parsedRecord) || !parsedTables.success) return { problems }
  const { spec, facts } = parsedSpec
  if (spec.id !== parsedId.slug) {
    problems.push(
      problem(
        ['spec', 'id'],
        `connector.json: id "${spec.id}" doesn't match the slug "${parsedId.slug}" in "${id}"`,
      ),
    )
  }
  problems.push(...communityProblems(spec, facts).map((p) => inFile('spec', 'connector.json', p)))
  problems.push(...versionProblems(spec, held))
  const currentSnapshot = tableSnapshot(spec, facts)
  if (!sameSnapshot(parsedTables.data, currentSnapshot)) {
    problems.push(
      problem(['tables'], `tables.json is behind what ${spec.version} lands; take the snapshot again`),
    )
  }
  if (held) {
    const changes = tableChangeProblemsWithCurrent(
      { version: held.version, tables: held.tables },
      spec,
      currentSnapshot,
    )
    for (const change of changes) {
      const path = change.column === null ? ['tables', change.table] : ['tables', change.table, change.column]
      problems.push(problem(path, change.message))
    }
  }
  if (problems.length > 0) return { problems }
  const accepted = {
    spec,
    facts,
    raw: shape.data.spec,
    record: parsedRecord.record,
    tables: parsedTables.data,
  }
  return { accepted }
}

// ADR 0015
function scriptRefusal({ script, path, where }: NamedScript): SpecProblem {
  const message =
    `connector.json: ${where} has the script ${script}, and a connector with a stream script stays in the ` +
    'project and is never published to the community'
  return problem(['spec', ...path], message)
}

function versionProblems(spec: ConnectorSpec, held: HeldConnector | null) {
  const at = ['spec', 'version']
  if (!versionParts(spec.version)) {
    return [problem(at, `connector.json: version "${spec.version}" is not x.y.z, e.g. 1.0.0`)]
  }
  if (held && !versionIsNewer(spec.version, held.version)) {
    const next = nextPatch(held.version)
    const suggestion = next ? `, to ${next} for a fix` : ''
    const message = `connector.json: version ${spec.version} is not greater than the ${held.version} the community holds; raise it${suggestion}`
    return [problem(at, message)]
  }
  return []
}

function inFile(key: string, file: string, p: SpecProblem): SpecProblem {
  return { path: [key, ...p.path], message: `${file}: ${p.message}` }
}
