import {
  CONNECTOR_CATEGORIES,
  formatDuration,
  parentNames,
  type ConnectorTestResult,
  type StreamScripts,
  type StreamSpec,
  type StreamTestResult,
} from '@etlo/connector-sdk'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import { connectorReferencePart, formatRefusal, referenceTopics } from './connector-reference.ts'
import { namesOrNone } from './names.ts'
import { firstLineOf } from './project-tools.ts'
import { readUrl } from './read-url.ts'
import { rejectPathSettings } from './source-tools.ts'

const PROGRESS_LINES = 20

async function* withProgress<T>(work: (report: (line: string) => void) => Promise<T>) {
  const lines: string[] = []
  let wake = () => {}
  let finished = false
  const outcome = work((line) => {
    lines.push(line)
    wake()
  })
  const finish = () => {
    finished = true
    wake()
  }
  void outcome.then(finish, finish)
  let shown = 0
  for (;;) {
    if (lines.length > shown) {
      shown = lines.length
      yield { status: 'running' as const, progress: lines.slice(-PROGRESS_LINES) }
      continue
    }
    if (finished) break
    await new Promise<void>((resolve) => (wake = resolve))
  }
  return await outcome
}

const COMMUNITY_MATCHES = 10

type CommunityMatch = Awaited<ReturnType<Engine['searchCommunity']>>[number]

function communityMatchForAgent({ id, name, description, category, version }: CommunityMatch) {
  return { id, name, description, category, version }
}

type ConnectorDetail = Awaited<ReturnType<Engine['connectorDetail']>>

const writtenSpecShape = z.looseObject({ streams: z.array(z.looseObject({ name: z.string() })) })

function writtenStreams(spec: unknown) {
  if (!writtenSpecShape.safeParse(spec).success) return []
  return (spec as z.infer<typeof writtenSpecShape>).streams
}

function sharedParts(spec: unknown) {
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec)) return spec
  const { streams: _streams, ...shared } = spec as Record<string, unknown>
  return shared
}

function streamOutline(stream: StreamSpec) {
  const parent = parentNames(stream)[0]
  return {
    name: stream.name,
    ...(stream.hidden ? { hidden: true } : { syncMode: stream.incremental ? 'incremental' : 'snapshot' }),
    primaryKey: stream.primaryKey,
    ...(stream.script ? { script: stream.script } : { method: stream.method, path: stream.path }),
    ...(parent ? { parent } : {}),
  }
}

function streamOutlines(spec: unknown, scripts: StreamScripts) {
  const parsed = parseConnectorSpec(spec, scripts)
  if ('problems' in parsed) return writtenStreams(spec).map((stream) => ({ name: stream.name }))
  return parsed.spec.streams.map(streamOutline)
}

function streamTestLine({
  stream,
  records,
  pages,
  complete,
  error,
  warnings,
  discoveredColumns,
  evolvedColumns,
}: StreamTestResult) {
  const discovered = Object.keys(discoveredColumns).length
  const evolved = Object.keys(evolvedColumns).length
  return {
    stream,
    records,
    pages,
    complete,
    ...(discovered > 0 ? { discoveredColumns: discovered } : {}),
    ...(evolved > 0 ? { evolvedColumns: evolved } : {}),
    ...(error ? { error: firstLineOf(error) } : {}),
    warnings: warnings.length,
  }
}

function testOutline({
  ok,
  account,
  pickers,
  discoveredStreams,
  streams,
  requests,
  testedAt,
}: ConnectorTestResult) {
  return {
    ok,
    testedAt,
    account,
    pickers,
    discoveredStreams,
    streams: streams.map(streamTestLine),
    requests: requests.length,
  }
}

function connectorOutline(detail: ConnectorDetail) {
  const { spec, streams: _summaries, scripts, lastTest, previousTest, ...listed } = detail
  return {
    ...listed,
    spec: sharedParts(spec),
    streams: spec === null ? null : streamOutlines(spec, scripts),
    lastTest: lastTest && testOutline(lastTest),
    previousTest: previousTest && testOutline(previousTest),
  }
}

function streamTestFindings({ sample: _sample, inferredSchema: _schema, ...findings }: StreamTestResult) {
  return findings
}

async function streamDefinition(engine: Engine, principal: Principal, connectorId: string, name: string) {
  const detail = await engine.connectorDetail(principal, connectorId)
  if (detail.spec === null) {
    throw new Error(
      `${detail.name} is built in: its streams are code, not a spec, so there is no stream to read.`,
    )
  }
  const streams = writtenStreams(detail.spec)
  const stream = streams.find((candidate) => candidate.name === name)
  if (!stream) {
    const known = namesOrNone(streams.map((candidate) => candidate.name))
    throw new Error(`Unknown stream "${name}" in ${detail.id}. Streams: ${known}`)
  }
  const tested = detail.lastTest?.streams.find((candidate) => candidate.stream === name)
  const test = tested ? streamTestFindings(tested) : null
  if (typeof stream.script !== 'string') return { connector: detail.id, stream, test }
  return { connector: detail.id, stream, script: detail.scripts[stream.script] ?? null, test }
}

function savedStream(result: Awaited<ReturnType<Engine['saveConnectorStream']>>['result'], name: string) {
  if (!result.saved) return result
  const table = result.streams.find((stream) => stream.name === name) ?? null
  return { saved: true as const, id: result.id, stream: name, table }
}

export function connectorTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }
  return {
    read_url: tool({
      description:
        'Read a public web page or file, such as API documentation or an OpenAPI spec, as text (up to 40k characters).',
      inputSchema: z.object({ url: z.string().url() }),
      execute: ({ url }, { abortSignal }) => readUrl(url, abortSignal),
    }),

    search_community: tool({
      description:
        'Search the community, the ready-made connectors anyone can add to a project, by the name of a tool or the kind ' +
        `of data it holds, by category, or both. Returns the best ${COMMUNITY_MATCHES} matches: each one's id, ` +
        'description, category and version.',
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe('Words naming the tool or its data, such as a product name or "invoices"'),
        category: z.enum(CONNECTOR_CATEGORIES).optional(),
      }),
      execute: async ({ query, category }) => {
        const matches = await engine.searchCommunity(principal, { text: query, category })
        const shown = matches.slice(0, COMMUNITY_MATCHES).map(communityMatchForAgent)
        return { matches: shown, total: matches.length }
      },
    }),

    get_connector: tool({
      description:
        "Read a connector by id, the project's own, a built-in or a community one not yet added, as an outline: its " +
        'spec without the streams (settings, hosts, auth, account, rate limit, response rules; none for a built-in), ' +
        'one line per stream (name, hidden or sync mode, primary key, method and path, parent stream), where it ' +
        'was added from, test settings status and a line per stream of the last two tests. get_stream reads a stream whole.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => connectorOutline(await engine.connectorDetail(principal, id)),
    }),

    get_stream: tool({
      description:
        "Read one stream of a connector whole, as written in its spec, with the last test's findings for it " +
        "(warnings, error, unmapped and empty fields, tables), and for a stream with a script the script's text as " +
        'script (null when its file is missing). Read the stream you change before saving it.',
      inputSchema: z.object({ connector: z.string(), stream: z.string() }),
      execute: ({ connector, stream }) => streamDefinition(engine, principal, connector, stream),
    }),

    connector_reference: tool({
      description:
        'Load the connector format and authoring guide, generated from the schema save_connector validates against. Without a topic: ' +
        'the core schema, authoring rules, and an index of the topics (including scraping); with one, ' +
        "that topic's part. Load it before writing or changing a connector, and the topics the connector needs. " +
        'Every result carries format, which saves pass back.',
      inputSchema: z.object({
        topic: z
          .enum(referenceTopics() as [string, ...string[]])
          .optional()
          .describe('A topic from the index; leave out for the index and the core'),
      }),
      execute: async ({ topic }) => connectorReferencePart(topic),
    }),

    save_connector: tool({
      description:
        'Create or replace a project connector, a declarative spec. The spec is validated first; on errors nothing is saved and the errors are returned. ' +
        'A stream that names a script keeps its file; one naming a file that is not there is refused.',
      inputSchema: z.object({
        spec: z.looseObject({}).describe('The connector spec, in the format connector_reference describes'),
        scripts: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Stream scripts by stream name, each the script's text. Each is written beside connector.json as " +
              "<stream>.js and sets that stream's script field. Leave out a stream that keeps the script it names.",
          ),
        format: z
          .string()
          .optional()
          .describe(
            'The format value connector_reference returned; a save without the current one is refused',
          ),
      }),
      execute: async ({ spec, scripts, format }) => {
        const refused = formatRefusal(format)
        if (refused) return refused
        const saved = await engine.saveConnector(principal, spec, { ...inTurn, scriptTexts: scripts ?? {} })
        return saved.result
      },
    }),

    save_stream: tool({
      description:
        "Add a stream to a project connector, or replace the one of the same name, without sending the connector's " +
        'other streams, which stay as they are. The whole connector is validated with the stream in place; on errors ' +
        'nothing is saved and the errors are returned, naming the stream. A stream saved without script has no ' +
        'script, and the file of the one it had is removed.',
      inputSchema: z.object({
        connector: z.string(),
        stream: z.looseObject({ name: z.string() }).describe('The whole stream, as get_stream reads it'),
        script: z
          .string()
          .optional()
          .describe(
            "The stream script's text, for a stream whose requests a script decides. It is written beside " +
              "connector.json as <stream>.js and sets the stream's script field.",
          ),
        format: z
          .string()
          .optional()
          .describe(
            'The format value connector_reference returned; a save without the current one is refused',
          ),
      }),
      execute: async ({ connector, stream, script, format }) => {
        const refused = formatRefusal(format)
        if (refused) return refused
        const save = { stream, scriptText: script ?? null }
        const saved = await engine.saveConnectorStream(principal, connector, save, inTurn)
        return savedStream(saved.result, stream.name)
      },
    }),

    remove_stream: tool({
      description:
        "Remove a stream from a project connector. Refused while another stream reads it as a parent or a source syncs it, and for the connector's last stream.",
      inputSchema: z.object({ connector: z.string(), stream: z.string() }),
      execute: async ({ connector, stream }) => {
        const removed = await engine.removeConnectorStream(principal, connector, stream, inTurn)
        if (!removed.result.saved) return removed.result
        return { removed: true as const, id: removed.result.id, stream }
      },
    }),

    test_connector: tool({
      description:
        'Test a connector against the real API without saving data. Non-secret test config can be set here; if settings are missing, ' +
        'nothing is fetched: it returns the requests it would send and the user is asked for the settings in the chat. ' +
        "communityWarnings are the community's rules the spec breaks (primary keys, incremental or fullRefreshReason, singular names, " +
        'category, description, setup); fix them like any other warning.',
      inputSchema: z.object({
        id: z.string(),
        config: z.looseObject({}).optional().describe('Non-secret config values to test with'),
      }),
      execute: async function* ({ id, config }, { abortSignal }) {
        await rejectPathSettings(engine, principal, id, config ?? {}, 'named')
        if (config) await engine.saveConnectorTestSettings(principal, id, { config })
        const startedAt = performance.now()
        const outcome = yield* withProgress((report) =>
          engine.testConnector(principal, id, abortSignal, report),
        )
        const elapsed = formatDuration(Math.round(performance.now() - startedAt))
        if (outcome.status === 'needs_settings') {
          const note = `${outcome.note} The user has been shown a form for these. Wait for them to fill it in, then test again.`
          yield { ...outcome, note }
          return
        }
        if (outcome.status === 'needs_desktop_app') {
          yield outcome
          return
        }
        const { requests, ...result } = outcome.result
        yield {
          status: outcome.status,
          ...result,
          requests: requests.slice(0, 10),
          totalRequests: requests.length,
          elapsed,
          communityWarnings: outcome.communityWarnings,
        }
      },
    }),

    delete_connector: tool({
      description:
        "Delete a project connector and its test settings. Built-in connectors can't be deleted; refused while a source uses it.",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => {
        await engine.deleteConnector(principal, id, inTurn)
        return { deleted: id }
      },
    }),
  }
}
