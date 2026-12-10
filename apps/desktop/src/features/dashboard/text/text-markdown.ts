import { getSchema, type JSONContent } from '@tiptap/core'
import { StarterKit } from '@tiptap/starter-kit'
import { MarkdownManager } from '@tiptap/markdown'
import { TableKit } from '@tiptap/extension-table'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import { Image } from '@tiptap/extension-image'
import { withLiveValuesAs } from '@etlo/live-value'
import { LIVE_VALUE_NODE, LiveValueNode } from '~/features/dashboard/text/live-value-node'

export const markdownExtensions = [
  // TipTap: @tiptap/markdown saves underline as <u> HTML, Markdown having no syntax for it, and StarterKit's
  // trailingNode appends an empty paragraph after a closing heading or table.
  StarterKit.configure({ underline: false, trailingNode: false }),
  TableKit.configure({ table: { resizable: false } }),
  TaskList,
  TaskItem.configure({ nested: true }),
  Image,
  LiveValueNode,
]

const manager = new MarkdownManager({ extensions: markdownExtensions })
export const textSchema = getSchema(markdownExtensions)

// TipTap: @tiptap/markdown 3.35 puts marks on text nodes only, when it reads and when it writes, so a live value
// goes through it as stand-in text that carries the marks around it.
const STAND_IN_OPEN = ''
const STAND_IN_FILL = ''
const STAND_IN_CLOSE = ''
const ESCAPED_BRACE = ''
const STAND_IN = /(\d+)*/g
const BRACE_RUN = /\{\{+/g

function standIn(index: number, length: number) {
  const open = `${STAND_IN_OPEN}${index}`
  return open + STAND_IN_FILL.repeat(Math.max(0, length - open.length - 1)) + STAND_IN_CLOSE
}

const isCode = (node: JSONContent) => node.type === 'codeBlock' || node.type === 'code'
const hasCodeMark = (node: JSONContent) => node.marks?.some(isCode) ?? false

function restoreSources(text: string, sources: readonly string[]) {
  return text.replace(STAND_IN, (_match, index: string) => sources[Number(index)] ?? '')
}

function splitText(node: JSONContent, sources: readonly string[]): JSONContent[] {
  const parts = (node.text ?? '').split(new RegExp(STAND_IN.source))
  return parts.flatMap((part, i): JSONContent[] => {
    if (i % 2 === 0) return part === '' ? [] : [{ ...node, text: part }]
    const live: JSONContent = { type: LIVE_VALUE_NODE, attrs: { source: sources[Number(part)] ?? '' } }
    return [node.marks ? { ...live, marks: node.marks } : live]
  })
}

function withLiveValueNodes(node: JSONContent, sources: readonly string[], inCode: boolean): JSONContent {
  const code = inCode || isCode(node)
  const attrs =
    node.attrs &&
    Object.fromEntries(
      Object.entries(node.attrs).map(([key, value]) => [
        key,
        typeof value === 'string' ? restoreSources(value, sources) : value,
      ]),
    )
  const content = node.content?.flatMap((child) => {
    if (child.type !== 'text') return [withLiveValueNodes(child, sources, code)]
    if (code || hasCodeMark(child)) return [{ ...child, text: restoreSources(child.text ?? '', sources) }]
    return splitText(child, sources)
  })
  return { ...node, ...(attrs && { attrs }), ...(content && { content }) }
}

function withStandIns(node: JSONContent, sources: string[], inCode: boolean): JSONContent {
  const code = inCode || isCode(node)
  if (!node.content) return node
  return {
    ...node,
    content: node.content.map((child) => {
      if (child.type === LIVE_VALUE_NODE) {
        const source = String(child.attrs?.source ?? '')
        const index = sources.push(source) - 1
        return {
          type: 'text',
          text: standIn(index, source.length),
          ...(child.marks && { marks: child.marks }),
        }
      }
      if (child.type !== 'text') return withStandIns(child, sources, code)
      if (code || hasCodeMark(child)) return child
      return {
        ...child,
        text: (child.text ?? '').replace(BRACE_RUN, (run) => ESCAPED_BRACE.repeat(run.length)),
      }
    }),
  }
}

// TipTap: @tiptap/markdown parses blank lines around the text as empty paragraphs.
const trimBlankLines = (markdown: string) => markdown.replace(/^(?:[ \t]*\n)+/, '').trimEnd()

const MARKDOWN_CACHE_LIMIT = 200
const markdownDocCache = new Map<string, JSONContent>()

export function markdownToDoc(markdown: string): JSONContent {
  const cached = markdownDocCache.get(markdown)
  if (cached) return cached
  const trimmed = trimBlankLines(markdown)
  const sources: string[] = []
  const text = withLiveValuesAs(trimmed, {
    live: (live) => standIn(sources.push(live.source) - 1, live.source.length),
    prose: (prose) => prose,
  })
  const parsed = withLiveValueNodes(manager.parse(text), sources, false)
  // ProseMirror: nodeFromJSON fills in the default attributes the parsed JSON leaves out, as the live document has
  // them.
  const doc = textSchema.nodeFromJSON(parsed).toJSON() as JSONContent
  if (markdownDocCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldest = markdownDocCache.keys().next().value
    if (oldest !== undefined) markdownDocCache.delete(oldest)
  }
  markdownDocCache.set(markdown, doc)
  return doc
}

const emptyParagraph = (node: JSONContent | undefined) => node?.type === 'paragraph' && !node.content?.length

// TipTap: @tiptap/markdown writes an empty paragraph that follows another as `&nbsp;`, so the empty paragraphs Enter
// leaves at either end are dropped before serializing.
function trimEmptyParagraphs(doc: JSONContent): JSONContent {
  const blocks = doc.content ?? []
  let start = 0
  let end = blocks.length
  while (start < end && emptyParagraph(blocks[start])) start++
  while (end > start && emptyParagraph(blocks[end - 1])) end--
  return { ...doc, content: blocks.slice(start, end) }
}

export function docToMarkdown(doc: JSONContent): string {
  const sources: string[] = []
  const written = manager.serialize(withStandIns(trimEmptyParagraphs(doc), sources, false)).trim()
  return restoreSources(written, sources).replaceAll(ESCAPED_BRACE, '\\{')
}

export type TextCommit = { kind: 'save'; markdown: string } | { kind: 'unchanged' } | { kind: 'empty' }

export function textCommit(loaded: string, doc: JSONContent): TextCommit {
  const markdown = docToMarkdown(doc)
  if (markdown === '') return { kind: 'empty' }
  // TipTap: @tiptap/markdown writes `*` bullets as `-` and pads tables, so the edit is compared with the loaded text
  // as the editor would write it, not with the raw string.
  if (markdown === docToMarkdown(markdownToDoc(loaded))) return { kind: 'unchanged' }
  return { kind: 'save', markdown }
}
