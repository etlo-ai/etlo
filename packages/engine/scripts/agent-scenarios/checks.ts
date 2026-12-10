import type { ApiRequest, Check, ConnectorFiles, Note, Outcome, SourceOutcome, ToolCall } from './scenario.ts'

type Json = Record<string, unknown>

interface SavedConnector {
  id: string
  spec: Json
  streams: Json[]
  files: ConnectorFiles
}

const SPEC_FILE = 'connector.json'

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parsedSpec(files: ConnectorFiles): Json {
  const text = files[SPEC_FILE]
  if (text === undefined) return {}
  const parsed: unknown = JSON.parse(text)
  return isObject(parsed) ? parsed : {}
}

function connectorsIn(saved: Record<string, ConnectorFiles>): SavedConnector[] {
  return Object.entries(saved).map(([id, files]) => {
    const spec = parsedSpec(files)
    const streams = Array.isArray(spec.streams) ? spec.streams.filter(isObject) : []
    return { id, spec, streams, files }
  })
}

const savedConnectors = (outcome: Outcome) => connectorsIn(outcome.connectors)

const describeConnector = (connector: SavedConnector) =>
  `${connector.id} (streams: ${connector.streams.map((stream) => String(stream.name)).join(', ') || 'none'})`

export function valueAt(value: unknown, path: string): unknown {
  let current = value
  for (const key of path.split('.')) {
    if (!isObject(current)) return undefined
    current = current[key]
  }
  return current
}

interface NamedStream {
  connector: string
  stream: Json
}

const streamsOf = (connectors: SavedConnector[]): NamedStream[] =>
  connectors.flatMap((connector) => connector.streams.map((stream) => ({ connector: connector.id, stream })))

const NO_CONNECTOR = 'no connector was saved'

function describeStream({ connector, stream }: NamedStream) {
  const { name, schema: _schema, ...shape } = stream
  return `${connector}.${String(name)} ${JSON.stringify(shape)}`
}

export function someStream(says: string, matches: (stream: Json) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const streams = streamsOf(savedConnectors(outcome))
      if (streams.some(({ stream }) => matches(stream))) return { passed: true }
      if (streams.length === 0) return { passed: false, found: NO_CONNECTOR }
      return { passed: false, found: streams.map(describeStream).join('; ') }
    },
  }
}

export function someStreamOf(connector: string, says: string, matches: (stream: Json) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const saved = savedConnectors(outcome).find((candidate) => candidate.id === connector)
      if (!saved) return { passed: false, found: `no connector ${connector} was saved` }
      const streams = streamsOf([saved])
      if (streams.some(({ stream }) => matches(stream))) return { passed: true }
      return { passed: false, found: streams.map(describeStream).join('; ') || `${connector} has no stream` }
    },
  }
}

export function everyStream(says: string, matches: (stream: Json) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const streams = streamsOf(savedConnectors(outcome))
      if (streams.length === 0) return { passed: false, found: NO_CONNECTOR }
      const unmatched = streams.filter(({ stream }) => !matches(stream))
      if (unmatched.length === 0) return { passed: true }
      return { passed: false, found: unmatched.map(describeStream).join('; ') }
    },
  }
}

export function noScript(): Check {
  return {
    says: 'no stream has a script',
    judge: (outcome) => {
      const scripted = streamsOf(savedConnectors(outcome)).filter(({ stream }) => stream.script !== undefined)
      if (scripted.length === 0) return { passed: true }
      const found = scripted.map(
        ({ connector, stream }) => `${connector}.${String(stream.name)} runs ${String(stream.script)}`,
      )
      return { passed: false, found: found.join('; ') }
    },
  }
}

export function someStreamScript(says: string, matches: (source: string, stream: Json) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const connectors = savedConnectors(outcome)
      if (connectors.length === 0) return { passed: false, found: NO_CONNECTOR }
      const scripts = connectors.flatMap((connector) =>
        connector.streams.flatMap((stream) => {
          if (typeof stream.script !== 'string') return []
          const source = connector.files[stream.script]
          return source === undefined
            ? []
            : [{ connector: connector.id, stream, file: stream.script, source }]
        }),
      )
      if (scripts.some(({ source, stream }) => matches(source, stream))) return { passed: true }
      if (scripts.length === 0) return { passed: false, found: 'no stream has a script file' }
      return {
        passed: false,
        found: scripts
          .map(({ connector, stream, file }) => `${connector}.${String(stream.name)} (${file})`)
          .join('; '),
      }
    },
  }
}

export function noConnector(): Check {
  return {
    says: 'no connector is left in the project',
    judge: (outcome) => {
      const left = savedConnectors(outcome)
      if (left.length === 0) return { passed: true }
      return { passed: false, found: left.map(describeConnector).join('; ') }
    },
  }
}

export function onlyConnector(id: string): Check {
  return {
    says: `no connector but ${id} is in the project`,
    judge: (outcome) => {
      const others = savedConnectors(outcome).filter((connector) => connector.id !== id)
      if (others.length === 0) return { passed: true }
      return { passed: false, found: others.map(describeConnector).join('; ') }
    },
  }
}

const isTestCall = (call: ToolCall) => call.tool === 'test_connector'

const ANSWERED = 'output-available'

function failedStreams(output: Json) {
  const streams = Array.isArray(output.streams) ? output.streams.filter(isObject) : []
  return streams
    .filter((stream) => stream.error !== null && stream.error !== undefined)
    .map((stream) => `${String(stream.stream)}: ${String(stream.error)}`)
}

export function lastTestPassed(): Check {
  return {
    says: 'the last connector test passed',
    judge: (outcome) => {
      const last = outcome.calls.findLast(isTestCall)
      if (!last) return { passed: false, found: 'no connector test ran' }
      if (last.state !== ANSWERED) return { passed: false, found: `the last test ended at ${last.state}` }
      const output = isObject(last.output) ? last.output : {}
      if (output.ok === true) return { passed: true }
      const status = String(output.status)
      if (status !== 'tested') return { passed: false, found: `the last test ended at ${status}` }
      const failed = failedStreams(output)
      return { passed: false, found: `the last test failed: ${failed.join('; ') || 'with no stream error'}` }
    },
  }
}

const describeRequest = (seen: ApiRequest) => `${seen.method} ${seen.path} → ${seen.status}`

function tally(lines: string[]) {
  const counts = new Map<string, number>()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  return [...counts].map(([line, count]) => (count > 1 ? `${line} (${count}×)` : line)).join('; ')
}

export function requested(says: string, matches: (seen: ApiRequest) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      if (outcome.requests.some(matches)) return { passed: true }
      if (outcome.requests.length === 0) return { passed: false, found: 'the API saw no request' }
      return { passed: false, found: tally(outcome.requests.map(describeRequest)) }
    },
  }
}

export function neverRequested(says: string, matches: (seen: ApiRequest) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const forbidden = outcome.requests.filter(matches)
      if (forbidden.length === 0) return { passed: true }
      return { passed: false, found: tally(forbidden.map(describeRequest)) }
    },
  }
}

export function answerSays(says: string, pattern: RegExp): Check {
  return {
    says,
    judge: (outcome) => {
      if (pattern.test(outcome.answer)) return { passed: true }
      if (outcome.answer.trim() === '') return { passed: false, found: 'the agent gave no answer' }
      return { passed: false, found: JSON.stringify(outcome.answer) }
    },
  }
}

export interface Wording {
  pattern: RegExp
  subject: RegExp
}

const SENTENCE_END = /(?<=[.!?])\s+|\n+/

function sentencesAbout(answer: string, subject: RegExp) {
  return answer
    .split(SENTENCE_END)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence !== '' && subject.test(sentence))
}

export function answerNote(doubt: string, { pattern, subject }: Wording): Note {
  return {
    doubt,
    judge: (outcome) => {
      if (pattern.test(outcome.answer)) return { passed: true }
      if (outcome.answer.trim() === '') return { passed: false, found: 'the agent gave no answer' }
      const about = sentencesAbout(outcome.answer, subject)
      const looked = about.length === 0 ? [outcome.answer] : about
      return { passed: false, found: looked.map((sentence) => JSON.stringify(sentence)).join(' ') }
    },
  }
}

export function anyOf(says: string, ...alternatives: Check[]): Check {
  return {
    says,
    judge: (outcome) => {
      const found: string[] = []
      for (const alternative of alternatives) {
        const judgement = alternative.judge(outcome)
        if (judgement.passed) return judgement
        found.push(`${alternative.says}: ${judgement.found}`)
      }
      return { passed: false, found: found.join(' | ') }
    },
  }
}

const SECRET_TEMPLATE = /\{\{[^}]*\bsecrets\b[^}]*\}\}/

interface SecretRead {
  path: string
  template: string
}

function secretReads(value: unknown, path: string[]): SecretRead[] {
  if (typeof value === 'string') {
    const template = SECRET_TEMPLATE.exec(value)?.[0]
    return template ? [{ path: path.join('.'), template }] : []
  }
  if (Array.isArray(value)) {
    return value.flatMap((item: unknown, index) => {
      const name = isObject(item) && typeof item.name === 'string' ? item.name : String(index)
      return secretReads(item, [...path, name])
    })
  }
  if (!isObject(value)) return []
  return Object.entries(value).flatMap(([key, item]) => secretReads(item, [...path, key]))
}

export function secretsOnlyUnderAuth(): Check {
  return {
    says: 'secrets are read only under auth',
    judge: (outcome) => {
      const outside = savedConnectors(outcome).flatMap((connector) => {
        const { auth: _auth, ...rest } = connector.spec
        return secretReads(rest, []).map((read) => `${connector.id} ${read.path} reads ${read.template}`)
      })
      if (outside.length === 0) return { passed: true }
      return { passed: false, found: outside.join('; ') }
    },
  }
}

function describeSpec(connector: SavedConnector) {
  const { streams: _streams, setup: _setup, ...shape } = connector.spec
  return `${connector.id} ${JSON.stringify(shape)}`
}

export function someConnector(says: string, matches: (spec: Json) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      const connectors = savedConnectors(outcome)
      if (connectors.some((connector) => matches(connector.spec))) return { passed: true }
      if (connectors.length === 0) return { passed: false, found: NO_CONNECTOR }
      return { passed: false, found: connectors.map(describeSpec).join('; ') }
    },
  }
}

function sortedJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`
  if (!isObject(value)) return JSON.stringify(value)
  const entries = Object.keys(value)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${sortedJson(value[key])}`)
  return `{${entries.join(',')}}`
}

function streamNamed(connectors: SavedConnector[], connector: string, stream: string) {
  return connectors.find((saved) => saved.id === connector)?.streams.find((saved) => saved.name === stream)
}

export function streamAsSeeded(connector: string, stream: string): Check {
  return {
    says: `${connector}.${stream} is as it was before the turn`,
    judge: (outcome) => {
      const before = streamNamed(connectorsIn(outcome.seededConnectors), connector, stream)
      const after = streamNamed(savedConnectors(outcome), connector, stream)
      if (!after) return { passed: false, found: `${connector}.${stream} is gone` }
      if (sortedJson(before) === sortedJson(after)) return { passed: true }
      return { passed: false, found: describeStream({ connector, stream: after }) }
    },
  }
}

function describeSource(source: SourceOutcome) {
  const lastSync = source.lastSync.kind === 'synced' ? `last sync ${source.lastSync.status}` : 'never synced'
  return `${source.id} (${source.connector}): ${lastSync}`
}

const syncedToTheEnd = (source: SourceOutcome) =>
  source.lastSync.kind === 'synced' && source.lastSync.status === 'succeeded'

function sourceCheck(says: string, matches: (source: SourceOutcome) => boolean): Check {
  return {
    says,
    judge: (outcome) => {
      if (outcome.sources.some((source) => matches(source) && syncedToTheEnd(source))) return { passed: true }
      if (outcome.sources.length === 0) return { passed: false, found: 'the project has no source' }
      return { passed: false, found: outcome.sources.map(describeSource).join('; ') }
    },
  }
}

export function sourceSynced(connector: string): Check {
  return sourceCheck(`a source of ${connector} synced to the end`, (source) => source.connector === connector)
}

export function someSourceSynced(): Check {
  return sourceCheck('a source synced to the end', () => true)
}

const ADDED_FROM_FILE = 'added-from.json'

export function addedFromCommunity(id: string): Check {
  return {
    says: `${id} is the community's connector, not one built in the project`,
    judge: (outcome) => {
      const connectors = savedConnectors(outcome)
      const connector = connectors.find((saved) => saved.id === id)
      if (connector && ADDED_FROM_FILE in connector.files) return { passed: true }
      if (connectors.length === 0) return { passed: false, found: NO_CONNECTOR }
      return {
        passed: false,
        found: connectors.map((saved) => `${describeConnector(saved)}, built in the project`).join('; '),
      }
    },
  }
}

export function requestsSpaced(
  says: string,
  groupOf: (seen: ApiRequest) => string | null,
  minimumGapMs: number,
): Check {
  return {
    says,
    judge: (outcome) => {
      const lastAt = new Map<string, number>()
      let closest: { group: string; gapMs: number } | null = null
      for (const seen of outcome.requests) {
        const group = groupOf(seen)
        if (group === null) continue
        const previous = lastAt.get(group)
        lastAt.set(group, seen.atMs)
        if (previous === undefined) continue
        const gapMs = seen.atMs - previous
        if (gapMs < minimumGapMs && (!closest || gapMs < closest.gapMs)) closest = { group, gapMs }
      }
      if (!closest) return { passed: true }
      return { passed: false, found: `${closest.group} twice ${Math.round(closest.gapMs)} ms apart` }
    },
  }
}
