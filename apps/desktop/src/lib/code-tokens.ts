import type { GrammarState, HighlighterCore } from 'shiki/core'
import { CODE_THEME, type CodeStyle } from '~/lib/code-colors'

export interface CodeToken {
  content: string
  style: CodeStyle
}

export type CodeTokenizerState = { grammar: GrammarState } | { text: string } | undefined

interface Tokenized {
  lines: CodeToken[][]
  state: CodeTokenizerState
}

export interface CodeTokenizer {
  tokenize(code: string, state?: CodeTokenizerState): Tokenized
}

export type LineTimeLimit = { ms: number } | 'none'

const SHOWN_LINE_TIME_LIMIT: LineTimeLimit = { ms: 500 }

const languages = {
  bash: () => import('shiki/langs/shellscript.mjs'),
  css: () => import('shiki/langs/css.mjs'),
  diff: () => import('shiki/langs/diff.mjs'),
  html: () => import('shiki/langs/html.mjs'),
  javascript: () => import('shiki/langs/javascript.mjs'),
  json: () => import('shiki/langs/json.mjs'),
  jsx: () => import('shiki/langs/jsx.mjs'),
  markdown: () => import('shiki/langs/markdown.mjs'),
  python: () => import('shiki/langs/python.mjs'),
  toml: () => import('shiki/langs/toml.mjs'),
  tsx: () => import('shiki/langs/tsx.mjs'),
  typescript: () => import('shiki/langs/typescript.mjs'),
  yaml: () => import('shiki/langs/yaml.mjs'),
}

const aliases: Record<string, keyof typeof languages> = {
  js: 'javascript',
  md: 'markdown',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  shellscript: 'bash',
  ts: 'typescript',
  yml: 'yaml',
  zsh: 'bash',
}

let highlighter: Promise<HighlighterCore> | undefined

function getHighlighter() {
  highlighter ??= Promise.all([import('shiki/core'), import('shiki/engine/javascript')]).then(
    ([{ createHighlighterCore }, { createJavaScriptRegexEngine }]) =>
      createHighlighterCore({
        // Shiki: a theme it is given has its colors and settings rewritten in place, so it gets a copy.
        themes: [structuredClone(CODE_THEME)],
        langs: [],
        engine: createJavaScriptRegexEngine({ forgiving: true }),
      }),
  )
  return highlighter
}

export async function loadTokenizer(
  language: string,
  lineTimeLimit: LineTimeLimit = SHOWN_LINE_TIME_LIMIT,
): Promise<CodeTokenizer | null> {
  const name = language.toLowerCase()
  if (name === 'sql') {
    const [dialect, lezer, highlight] = await Promise.all([
      import('~/lib/duckdb-dialect'),
      import('@lezer/highlight'),
      import('~/lib/code-editor-highlight'),
    ])
    return sqlTokenizer(dialect, lezer, highlight)
  }
  const lang = name === 'ansi' ? name : name in languages ? (name as keyof typeof languages) : aliases[name]
  if (!lang) return null

  const shiki = await getHighlighter()
  if (lang !== 'ansi' && !shiki.getLoadedLanguages().includes(lang)) await shiki.loadLanguage(languages[lang])
  return shikiTokenizer(shiki, lang, lineTimeLimit)
}

function shikiTimeLimitMs(limit: LineTimeLimit) {
  const SHIKI_NO_LIMIT_MS = 0
  return limit === 'none' ? SHIKI_NO_LIMIT_MS : limit.ms
}

function shikiTokenizer(shiki: HighlighterCore, lang: string, lineTimeLimit: LineTimeLimit): CodeTokenizer {
  const tokenizeTimeLimit = shikiTimeLimitMs(lineTimeLimit)
  const theme = CODE_THEME.name ?? 'etlo-code'
  const tokenize = (text: string, grammarState?: GrammarState) =>
    shiki.codeToTokens(text, { lang, theme, grammarState, tokenizeTimeLimit }).tokens
  return {
    tokenize(code, state) {
      const grammar = state && 'grammar' in state ? state.grammar : undefined
      // Shiki: ANSI has no grammar state, so each line is tokenized on its own and gets the same colors whether
      // it arrives in one piece or streams.
      const tokens =
        lang === 'ansi' ? code.split('\n').flatMap((line) => tokenize(line)) : tokenize(code, grammar)
      const lines = tokens.map((line) =>
        line.map((token) => ({ content: token.content, style: shikiStyle(token.color, token.fontStyle) })),
      )
      const last = shiki.getLastGrammarState(tokens)
      return { lines, state: last ? { grammar: last } : undefined }
    },
  }
}

// Shiki: its font style bits are a `declare const enum`, which a module compiled on its own can't read as a value.
const FontStyle = { Italic: 1, Bold: 2, Underline: 4, Strikethrough: 8 } as const

function shikiStyle(color: string | undefined, fontStyle: number | undefined): CodeStyle {
  const decorations = [
    fontStyle && fontStyle & FontStyle.Underline ? 'underline' : '',
    fontStyle && fontStyle & FontStyle.Strikethrough ? 'line-through' : '',
  ].filter(Boolean)
  return {
    ...(color && color !== CODE_THEME.colors?.['editor.foreground'] && { color }),
    ...(fontStyle && fontStyle & FontStyle.Italic && { fontStyle: 'italic' }),
    ...(fontStyle && fontStyle & FontStyle.Bold && { fontWeight: 'bold' }),
    ...(decorations.length > 0 && { textDecoration: decorations.join(' ') }),
  }
}

function sqlTokenizer(
  { DuckDB }: typeof import('~/lib/duckdb-dialect'),
  { highlightCode }: typeof import('@lezer/highlight'),
  { sqlCodeHighlighter, sqlCodeStyle }: typeof import('~/lib/code-editor-highlight'),
): CodeTokenizer {
  return {
    tokenize(code, state) {
      const before = state && 'text' in state ? state.text : undefined
      const text = before === undefined ? code : `${before}\n${code}`
      const start = before === undefined ? 0 : before.length + 1
      let currentLine: CodeToken[] = []
      const lines: CodeToken[][] = [currentLine]
      highlightCode(
        text,
        DuckDB.language.parser.parse(text),
        sqlCodeHighlighter,
        (content, classes) => {
          currentLine.push({ content, style: classes ? sqlCodeStyle(classes) : {} })
        },
        () => {
          currentLine = []
          lines.push(currentLine)
        },
        start,
        text.length,
      )
      return { lines, state: { text } }
    },
  }
}
