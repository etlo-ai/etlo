import {
  componentOrder,
  connectorSpecJsonSchema,
  mergedTransports,
  renderComponent,
  type Schema,
} from './reference-schema.ts'
import { exportJobsSection, fileStreamsSection, streamScriptsSection } from './reference-file-sections.ts'
import {
  dynamicSchemasSection,
  streamTemplatesSection,
  structuredListSection,
} from './reference-dynamic-sections.ts'
import {
  browserSection,
  columnarSection,
  exampleSections,
  expressionsSection,
  pageExtractionSection,
  recordsSection,
  signInSection,
} from './reference-sections.ts'

export {
  DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC,
  REPORT_BUILDER_EXAMPLE_SPEC,
  SCHEMA_EVOLVE_EXAMPLE_SPEC,
} from './reference-dynamic-examples.ts'
export {
  COLUMNAR_EXAMPLE,
  EXAMPLE_SPEC,
  EXPORT_EXAMPLE_SPEC,
  FILE_EXAMPLE_SPEC,
  GRAPHQL_EXAMPLE_SPEC,
  PAGE_EXTRACTION_EXAMPLE_SPEC,
  PULL_REQUESTS_EXAMPLE_STREAM,
  RECORDS_EXAMPLES,
  SEARCH_EXAMPLE_STREAM,
  STREAM_SCRIPT_EXAMPLE,
} from './reference-examples.ts'
export { connectorSpecJsonSchema } from './reference-schema.ts'

interface ReferenceTopic {
  topic: string
  about: string
  text: string
}

export interface ConnectorReference {
  core: string
  topics: ReferenceTopic[]
}

const CORE_COMPONENTS = ['ConnectorSpec', 'Stream']

interface TopicSource extends Omit<ReferenceTopic, 'text'> {
  components: string[]
  prose?: () => string[]
}

const TOPICS: TopicSource[] = [
  {
    topic: 'settings',
    about: 'Settings the user fills in, the options a setting offers, the setup guide and change notes.',
    components: ['Setup', 'SetupStep', 'ChangeNote', 'ConfigField', 'FieldOptions'],
  },
  {
    topic: 'structured_list',
    about:
      'Repeatable structured settings (such as custom reports) with flat sub-fields and live sub-field options.',
    components: ['StructuredListField'],
    prose: () => [structuredListSection()],
  },
  {
    topic: 'auth',
    about: 'How requests authenticate (keys, bearer, basic, token exchanges, signed JWTs) and the account.',
    components: ['Auth', 'AuthExtra', 'TokenCredentials', 'TokenAttach', 'Account'],
  },
  {
    topic: 'response_rules',
    about: 'Retrying, skipping or failing on a response, such as a rate limit or an error inside a 200.',
    components: ['ResponseRule'],
  },
  {
    topic: 'paging',
    about: 'Getting from one page to the next, and reading past a cap on pages with a keyset.',
    components: ['Pagination', 'Keyset'],
  },
  {
    topic: 'file_streams',
    about:
      'A stream whose data is one or more files (jsonl, csv/TSV, xml, json_array; automatic ZIP and gzip ' +
      'unpacking, entry globs, and multi-file urls).',
    components: ['StreamFile'],
    prose: () => [fileStreamsSection()],
  },
  {
    topic: 'export_jobs',
    about:
      'Asynchronous export jobs (create, poll, resumable jobId/ttl, expired URL refresh) composing with file ' +
      'streams or path + pagination.',
    components: ['ExportJob'],
    prose: () => [exportJobsSection()],
  },
  {
    topic: 'stream_scripts',
    about:
      "A stream script: JavaScript for one stream's requests when no declarative mechanism fits (bespoke export " +
      'recovery, recursion, a request per record, paged file lists), including the streaming file() helper.',
    components: [],
    prose: () => [streamScriptsSection()],
  },
  {
    topic: 'cursors',
    about: 'Incremental reads by a last-modified cursor, and tombstones for deleted records.',
    components: ['Incremental', 'Tombstones'],
  },
  {
    topic: 'partitions',
    about: "Running a stream once per setting value or parent record, and lookups of a page's records.",
    components: ['Partition', 'Lookup'],
  },
  {
    topic: 'record_mapping',
    about: 'The record schema, columnar reports and records expressions for responses a path cannot read.',
    components: ['RecordSchema', 'JsonSchemaProperty', 'Columnar'],
    prose: () => [columnarSection(), recordsSection()],
  },
  {
    topic: 'dynamic_schemas',
    about:
      'Discovering columns at sync time: metadata-driven schemaFrom and data-driven schemaDrift "evolve", with worked examples.',
    components: ['SchemaFrom'],
    prose: () => [dynamicSchemasSection()],
  },
  {
    topic: 'stream_templates',
    about:
      'Instantiating zero or more streams at discover time from a hidden discovery stream or structured_list setting, with a report-builder example.',
    components: ['StreamTemplate', 'StreamTemplateFrom'],
    prose: () => [streamTemplatesSection()],
  },
  {
    topic: 'browser',
    about:
      'The browser transport: a website read from inside its own pages, for data behind a sign-in or with no API.',
    components: ['Browser', 'BrowserPost'],
    prose: () => [browserSection()],
  },
  {
    topic: 'sign_in',
    about:
      'Signing in to a site behind a login: the check a sync runs first, and what happens when it fails.',
    components: ['SignedIn'],
    prose: () => [signInSection()],
  },
  {
    topic: 'page_extraction',
    about:
      'Reading a stream from the rendered page with CSS selectors, for data no request of the site carries, ' +
      'and a detail page per record of a list.',
    components: ['PageExtraction'],
    prose: () => [pageExtractionSection()],
  },
  {
    topic: 'expressions',
    about: 'What a {{ }} template reads and computes, its limits and the functions it can call.',
    components: [],
    prose: () => [expressionsSection()],
  },
  {
    topic: 'examples',
    about: 'Three whole specs: a REST API with partitions and cursors, a GraphQL API and a search endpoint.',
    components: [],
    prose: exampleSections,
  },
]

function firstSentence(text: string) {
  return /^.*?\.(?=\s|$)/.exec(text)?.[0] ?? text
}

function renderConnectorReference(): ConnectorReference {
  const schema = connectorSpecJsonSchema()
  const defs = (schema.$defs ?? {}) as Record<string, Schema>
  const root = mergedTransports(defs.ConnectorSpec ?? schema)
  const render = (name: string) => {
    const target = name === 'ConnectorSpec' ? root : defs[name]
    if (!target) throw new Error(`Unknown connector spec component: ${name}`)
    return renderComponent(name, target).join('\n')
  }
  const filed = new Set([...CORE_COMPONENTS, ...TOPICS.flatMap((topic) => topic.components)])
  const unfiled = componentOrder(root, defs)
    .filter((name) => !filed.has(name))
    .map((name): TopicSource => ({
      topic: name.toLowerCase(),
      about: firstSentence(defs[name]?.description ?? name),
      components: [name],
    }))
  const topics = [...TOPICS, ...unfiled].map(({ topic, about, components, prose }) => ({
    topic,
    about,
    text: [...components.map(render), ...(prose?.() ?? [])].join('\n\n'),
  }))
  return { core: CORE_COMPONENTS.map(render).join('\n\n'), topics }
}

let rendered: ConnectorReference | undefined

export function connectorReference() {
  rendered ??= renderConnectorReference()
  return rendered
}

export function connectorFormat() {
  const { core, topics } = connectorReference()
  return [core, ...topics.map((topic) => topic.text)].join('\n\n')
}
