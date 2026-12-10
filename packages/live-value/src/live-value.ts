export type LiveValueRow = 'first' | 'last'

export type LiveValueReference =
  | { kind: 'column'; widget: string; column: string; row: LiveValueRow }
  | { kind: 'change'; widget: string; row: LiveValueRow }
  | { kind: 'comparison'; widget: string }
  | { kind: 'filter'; filter: string }
  | { kind: 'malformed'; problem: string }
  | { kind: 'malformed'; problem: string; widget: string; unreadable: 'column' | 'row' }

export type WellFormedReference = Exclude<LiveValueReference, { kind: 'malformed' }>

export interface LiveValueInMarkdown {
  source: string
  start: number
  reference: LiveValueReference
}

const PLAIN_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const INDENTED = /^(?: {4}| {0,3}\t)/
const BLANK = /^[ \t]*$/
const LIST_ITEM = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
const FIRST_ROW = 'first'

const EXAMPLES = 'write {{widget.column}}, {{widget.column: first}} or {{filter}}'

function malformed(problem: string): LiveValueReference {
  return { kind: 'malformed', problem }
}

const unreadableRow = (widget: string, problem: string): LiveValueReference => ({
  kind: 'malformed',
  problem,
  widget,
  unreadable: 'row',
})

function readRow(widget: string, option: string | undefined): LiveValueRow | LiveValueReference {
  if (option === undefined) return 'last'
  if (option === FIRST_ROW) return 'first'
  return unreadableRow(
    widget,
    `": ${option}" isn't a row; write ": first" for the first row, or nothing for the last`,
  )
}

export const insideBraces = (source: string) => source.slice(2, -2).trim()

function readWidgetField(widget: string, field: string, option: string | undefined): LiveValueReference {
  if (!PLAIN_NAME.test(widget)) return malformed(`"${widget}" isn't a widget id; ${EXAMPLES}`)
  if (!PLAIN_NAME.test(field)) {
    const problem = `"${field}" isn't a plain column name; alias the column in the widget's query (… as total_revenue) and read that`
    return { kind: 'malformed', problem, widget, unreadable: 'column' }
  }
  const row = readRow(widget, option)
  if (typeof row !== 'string') return row
  if (field === 'change') return { kind: 'change', widget, row }
  if (field === 'comparison') {
    if (option !== undefined) return unreadableRow(widget, `A comparison has no rows; drop ": ${option}"`)
    return { kind: 'comparison', widget }
  }
  return { kind: 'column', widget, column: field, row }
}

export function readLiveValue(source: string): LiveValueReference {
  const inner = insideBraces(source)
  if (inner === '') return malformed(`An empty live value; ${EXAMPLES}`)
  const [target = '', ...options] = inner.split(':').map((part) => part.trim())
  if (options.length > 1) return malformed(`"${inner}" has more than one ":"; ${EXAMPLES}`)
  const option = options[0]
  const dot = target.indexOf('.')
  if (dot < 0) {
    if (!PLAIN_NAME.test(target)) return malformed(`"${target}" isn't a widget or filter id; ${EXAMPLES}`)
    if (option !== undefined) return malformed(`A filter has no rows; drop ": ${option}" from {{${target}}}`)
    return { kind: 'filter', filter: target }
  }
  return readWidgetField(target.slice(0, dot), target.slice(dot + 1), option)
}

export function printLiveValue(reference: WellFormedReference): string {
  switch (reference.kind) {
    case 'filter':
      return `{{${reference.filter}}}`
    case 'comparison':
      return `{{${reference.widget}.comparison}}`
    case 'change':
      return `{{${reference.widget}.change${rowSuffix(reference.row)}}}`
    case 'column':
      return `{{${reference.widget}.${reference.column}${rowSuffix(reference.row)}}}`
  }
}

const rowSuffix = (row: LiveValueRow) => (row === 'first' ? `: ${FIRST_ROW}` : '')

interface Stretch {
  start: number
  end: number
}

const closesFence = (opening: string, fence: string, rest: string) =>
  fence[0] === opening[0] && fence.length >= opening.length && rest.trim() === ''

function opensFence(match: RegExpExecArray | null): string | null {
  const [, fence, info = ''] = match ?? []
  if (fence === undefined || (fence.startsWith('`') && info.includes('`'))) return null
  return fence
}

type CodeBlock = { kind: 'none' } | { kind: 'fenced'; fence: string } | { kind: 'indented' }

interface LineContext {
  afterBlank: boolean
  inList: boolean
}

function inListAfter(line: string, context: LineContext) {
  if (LIST_ITEM.test(line)) return true
  if (BLANK.test(line) || INDENTED.test(line)) return context.inList
  return context.inList && !context.afterBlank
}

function opensCode(line: string, context: LineContext): CodeBlock {
  if (context.afterBlank && !context.inList && INDENTED.test(line) && !BLANK.test(line)) {
    return { kind: 'indented' }
  }
  const fence = opensFence(FENCE.exec(line))
  return fence === null ? { kind: 'none' } : { kind: 'fenced', fence }
}

function stillCode(block: CodeBlock, line: string) {
  if (block.kind === 'indented') return BLANK.test(line) || INDENTED.test(line)
  if (block.kind === 'none') return false
  const match = FENCE.exec(line)
  return !(match?.[1] && closesFence(block.fence, match[1], match[2] ?? ''))
}

const mayContainCodeBlock = (markdown: string) =>
  markdown.includes('```') || markdown.includes('~~~') || markdown.includes('    ') || markdown.includes('\t')

function outsideCode(markdown: string): Stretch[] {
  if (!mayContainCodeBlock(markdown)) return [{ start: 0, end: markdown.length }]
  const stretches: Stretch[] = []
  let block: CodeBlock = { kind: 'none' }
  let context: LineContext = { afterBlank: true, inList: false }
  let prose = 0
  let offset = 0
  for (const line of markdown.split('\n')) {
    if (block.kind === 'fenced') {
      if (!stillCode(block, line)) {
        block = { kind: 'none' }
        prose = offset + line.length + 1
      }
    } else {
      if (block.kind === 'indented' && !stillCode(block, line)) {
        block = { kind: 'none' }
        prose = offset
      }
      if (block.kind === 'none') {
        block = opensCode(line, context)
        if (block.kind !== 'none') stretches.push({ start: prose, end: offset })
      }
      context = { afterBlank: BLANK.test(line), inList: inListAfter(line, context) }
    }
    offset += line.length + 1
  }
  if (block.kind === 'none') stretches.push({ start: prose, end: markdown.length })
  return stretches
}

function runLength(text: string, at: number, char: string) {
  let end = at
  while (text[end] === char) end++
  return end - at
}

const BLANK_LINE = /\n[ \t]*\n/g

function paragraphEnd(text: string, at: number, end: number) {
  BLANK_LINE.lastIndex = at
  return Math.min(BLANK_LINE.exec(text)?.index ?? end, end)
}

function afterCodeSpan(text: string, at: number, stretchEnd: number): number {
  const length = runLength(text, at, '`')
  const end = paragraphEnd(text, at, stretchEnd)
  let search = at + length
  while (search < end) {
    const next = text.indexOf('`', search)
    if (next < 0 || next >= end) break
    const closing = runLength(text, next, '`')
    if (closing === length) return next + closing
    search = next + closing
  }
  return at + length
}

function afterLinkDestination(text: string, at: number, end: number): number {
  const close = text.indexOf(')', at)
  return close < 0 || close >= end ? at : close + 1
}

const SCAN_TOKEN = /\\[!-/:-@[-`{-~]|`+|\]\(|\{\{[^{}\n]*\}\}/g

function scan(markdown: string, { start, end }: Stretch, found: LiveValueInMarkdown[]) {
  SCAN_TOKEN.lastIndex = start
  let match: RegExpExecArray | null
  while ((match = SCAN_TOKEN.exec(markdown)) !== null) {
    const at = match.index
    if (at >= end) break
    const token = match[0]
    const first = token.charCodeAt(0)
    if (first === 92) {
      continue
    }
    if (first === 96) {
      SCAN_TOKEN.lastIndex = afterCodeSpan(markdown, at, end)
    } else if (first === 93) {
      SCAN_TOKEN.lastIndex = afterLinkDestination(markdown, at + 2, end)
    } else if (at + token.length <= end) {
      found.push({ source: token, start: at, reference: readLiveValue(token) })
    }
  }
}

export function liveValuesIn(markdown: string): LiveValueInMarkdown[] {
  if (!markdown.includes('{{')) return []
  const found: LiveValueInMarkdown[] = []
  for (const stretch of outsideCode(markdown)) scan(markdown, stretch, found)
  return found
}

export const isPlainColumn = (name: string) => PLAIN_NAME.test(name)

export interface LiveValuesAs {
  live: (live: LiveValueInMarkdown) => string
  prose: (text: string) => string
}

export function withLiveValuesAs(markdown: string, { live, prose }: LiveValuesAs): string {
  let written = ''
  let at = 0
  for (const found of liveValuesIn(markdown)) {
    written += prose(markdown.slice(at, found.start)) + live(found)
    at = found.start + found.source.length
  }
  return written + prose(markdown.slice(at))
}

const BLOCK_MARKS = /^[#>*\-\s]+/
const EMPHASIS = /\*+|~~|`|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu
const UNTITLED = 'Text'

const FIRST_NON_BLANK_LINE = /^[ \t]*\S[^\n]*/m

export function titleLineOf(markdown: string): string {
  const line = FIRST_NON_BLANK_LINE.exec(markdown)?.[0]
  if (line === undefined) return UNTITLED
  const words = line.replace(BLOCK_MARKS, '')
  const title = withLiveValuesAs(words, {
    live: (live) => live.source,
    prose: (text) => text.replace(EMPHASIS, ''),
  })
  return title || UNTITLED
}
