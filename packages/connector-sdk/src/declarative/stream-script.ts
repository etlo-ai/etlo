import type { parse as babelParse } from '@babel/parser'
import type { ConnectorSpec, ConnectorSpecInput, StreamSpec } from './spec.ts'
import { scriptsNamed, type NamedScript } from './spec-helpers.ts'
import { problem, type SpecPath, type SpecProblem } from './spec-problems.ts'

export { scriptsNamed, type NamedScript }

let cachedBabelParse: typeof babelParse | undefined
function loadBabelParse(): typeof babelParse {
  cachedBabelParse ??= (require('@babel/parser') as { parse: typeof babelParse }).parse
  return cachedBabelParse
}

export type StreamScripts = Readonly<Record<string, string>>

const DECIDED_BY_SCRIPT = [
  'path',
  'method',
  'params',
  'headers',
  'body',
  'pagination',
  'file',
  'export',
  'tombstones',
] as const

const BOUNDS_SENT_BY_SCRIPT = ['param', 'endParam'] as const

interface ScriptAt {
  script: string
  path: SpecPath
  where: string
}

interface ScriptStream extends ScriptAt {
  writtenFields: string[]
}

export function isScriptProblem({ path }: SpecProblem) {
  return path.length === 3 && path[0] === 'streams' && path[2] === 'script'
}

export function unloadableScripts(spec: ConnectorSpec, scripts: StreamScripts): ReadonlyMap<string, string> {
  const unloadable = new Map<string, string>()
  spec.streams.forEach((stream, i) => {
    if (stream.script === undefined) return
    const at = { script: stream.script, path: ['streams', i], where: `streams.${stream.name}` }
    const problems = scriptFileProblems(spec, at, scripts)
    if (problems.length > 0) unloadable.set(stream.name, problems.map((found) => found.message).join('; '))
  })
  return unloadable
}

export function streamScriptProblems(
  spec: ConnectorSpec,
  asWritten: ConnectorSpecInput,
  scripts: StreamScripts,
): SpecProblem[] {
  return spec.streams.flatMap((stream, i) => {
    const path = ['streams', i]
    const where = `streams.${stream.name}`
    if (stream.script === undefined) return pathProblems(stream, path, where)
    const writtenFields = Object.keys(asWritten.streams?.[i] ?? {})
    const at = { script: stream.script, path, where, writtenFields }
    return [...scriptStreamProblems(spec, at, scripts), ...boundsProblems(stream, at)]
  })
}

function boundsProblems(stream: StreamSpec, at: ScriptStream): SpecProblem[] {
  const incremental = stream.incremental
  if (!incremental) return []
  return BOUNDS_SENT_BY_SCRIPT.filter((field) => incremental[field] !== undefined).map((field) =>
    problem(
      [...at.path, 'incremental', field],
      `${at.where}: the script ${at.script} sends the requests, so incremental has no ${field}; the script ` +
        "reads the read's bounds from window.start and window.end",
    ),
  )
}

function pathProblems(stream: StreamSpec, path: SpecPath, where: string): SpecProblem[] {
  if (stream.path !== undefined) return []
  if (stream.export !== undefined) {
    if (stream.file !== undefined && (stream.file.url !== undefined || stream.file.urls !== undefined)) {
      return []
    }
    return [
      problem(
        [...path, 'path'],
        `${where}: an export stream without path needs file.url or file.urls to download from the export response; add path, or set file.url / file.urls`,
      ),
    ]
  }
  return [
    problem([...path, 'path'], `${where}: a stream needs a path, or a script that decides its requests`),
  ]
}

function scriptStreamProblems(spec: ConnectorSpec, at: ScriptStream, scripts: StreamScripts): SpecProblem[] {
  const fileProblems = scriptFileProblems(spec, at, scripts)
  if (spec.transport === 'browser' || scriptNameProblem(at.script)) return fileProblems
  const decided = DECIDED_BY_SCRIPT.filter((field) => at.writtenFields.includes(field)).map((field) =>
    problem(
      [...at.path, field],
      `${at.where}: the script ${at.script} decides the requests, so the stream has no ${field}`,
    ),
  )
  return [...decided, ...fileProblems]
}

function scriptFileProblems(spec: ConnectorSpec, at: ScriptAt, scripts: StreamScripts): SpecProblem[] {
  const scriptPath = [...at.path, 'script']
  if (spec.transport === 'browser') {
    const message =
      `${at.where}: a browser connector's requests go out inside the user's signed-in session, so it runs no ` +
      'script; read the stream with a path, or make the connector transport "http"'
    return [problem(scriptPath, message)]
  }
  const nameProblem = scriptNameProblem(at.script)
  if (nameProblem) return [problem(scriptPath, `${at.where}: ${nameProblem}`)]
  const source = Object.hasOwn(scripts, at.script) ? scripts[at.script] : undefined
  if (source === undefined) {
    const message =
      `${at.where}: there is no ${at.script} beside connector.json; write the stream's script there, or name ` +
      'the file it is in'
    return [problem(scriptPath, message)]
  }
  const found = scriptSourceProblems(source, at.script)
  return found.map((message) => problem(scriptPath, `${at.where}: ${message}`))
}

function scriptNameProblem(name: string): string | null {
  const beside = 'a script is a file beside connector.json, e.g. invoice.js'
  const parts = name.split(/[\\/]/)
  if (parts.includes('..') || parts[0] === '') return `${name} leads out of the connector's folder; ${beside}`
  if (parts.length > 1) return `${name} names a folder; ${beside}`
  if (!name.endsWith('.js')) return `${name} is not a .js file; a script is plain JavaScript, e.g. invoice.js`
  return null
}

type Program = ReturnType<typeof babelParse>['program']

function scriptSourceProblems(source: string, file: string): string[] {
  let program: Program
  try {
    program = loadBabelParse()(source, { sourceType: 'module' }).program
  } catch (error) {
    return [`${file} is not valid JavaScript: ${error instanceof Error ? error.message : String(error)}`]
  }
  return [...exportProblems(program, file), ...wordsOffTheInterface(program, file)]
}

function exportProblems(program: Program, file: string): string[] {
  const others = program.body.filter(
    (statement) => statement.type === 'ExportNamedDeclaration' || statement.type === 'ExportAllDeclaration',
  )
  const problems = others.map(
    (statement) =>
      `${file} has an export besides its default on line ${statement.loc?.start.line}; a script exports its one function only`,
  )
  const exported = program.body.find((statement) => statement.type === 'ExportDefaultDeclaration')
  const declared = exported?.declaration
  const isAsyncGenerator = declared?.type === 'FunctionDeclaration' && declared.async && declared.generator
  if (!isAsyncGenerator) {
    problems.push(
      `${file} must default-export one async generator function, ` +
        'export default async function* read({ request, wait, log }) { … }, which yields pages',
    )
  }
  return problems
}

const OFF_THE_INTERFACE = new Set(['fetch', 'require', 'process', 'Bun'])

interface SyntaxNode {
  type: string
  loc?: { start: { line: number } } | null
  [field: string]: unknown
}

interface WordUse {
  word: string
  line: number
}

// ADR 0015
function wordsOffTheInterface(program: Program, file: string): string[] {
  const uses = new Map<string, number>()
  for (const use of wordUses(program.body, null, '')) {
    if (!uses.has(use.word)) uses.set(use.word, use.line)
  }
  return [...uses].map(
    ([word, line]) =>
      `${file} names ${word} on line ${line}; a script sends requests with request, waits with wait and logs ` +
      'with log, all handed to it in its argument, and uses no fetch, import, require, process or Bun',
  )
}

function* wordUses(value: unknown, parent: SyntaxNode | null, field: string): Generator<WordUse> {
  if (Array.isArray(value)) {
    for (const item of value) yield* wordUses(item, parent, field)
    return
  }
  if (!isSyntaxNode(value)) return
  const line = value.loc?.start.line ?? 0
  if (isImport(value)) yield { word: 'import', line }
  const name = value.type === 'Identifier' ? String(value.name) : ''
  if (OFF_THE_INTERFACE.has(name) && !isFieldName(parent, field)) yield { word: name, line }
  for (const [key, child] of Object.entries(value)) yield* wordUses(child, value, key)
}

function isImport(node: SyntaxNode) {
  if (node.type === 'ImportDeclaration' || node.type === 'Import' || node.type === 'ImportExpression') {
    return true
  }
  return node.type === 'MetaProperty' && isSyntaxNode(node.meta) && node.meta.name === 'import'
}

const KEYED = new Set([
  'ObjectProperty',
  'ObjectMethod',
  'ClassProperty',
  'ClassMethod',
  'ClassAccessorProperty',
])

function isFieldName(parent: SyntaxNode | null, field: string) {
  if (!parent) return false
  if (parent.type === 'MemberExpression' || parent.type === 'OptionalMemberExpression') {
    return field === 'property' && !parent.computed && !isGlobalObject(parent.object)
  }
  if (KEYED.has(parent.type)) return field === 'key' && !parent.computed
  return field === 'label' || parent.type === 'PrivateName' || parent.type === 'MetaProperty'
}

const GLOBAL_OBJECTS = new Set(['globalThis', 'self', 'global', 'window'])

const isGlobalObject = (node: unknown) =>
  isSyntaxNode(node) && node.type === 'Identifier' && GLOBAL_OBJECTS.has(String(node.name))

function isSyntaxNode(value: unknown): value is SyntaxNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string'
}
