import { describe, expect, test } from 'bun:test'
import { highlightTree } from '@lezer/highlight'
import { COLOR_ROLES, STOCK_THEME, resolveTheme, type ThemeAppearance } from '@etlo/theme'
import { createHighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { CODE_DIFF_THEME, CODE_THEME } from '~/lib/code-colors'
import { codeHighlightStyle } from '~/lib/code-editor-highlight'
import { loadTokenizer, type CodeToken } from '~/lib/code-tokens'
import { DuckDB } from '~/lib/duckdb-dialect'

const SNIPPETS: Record<string, string> = {
  json: '{\n  "id": 42,\n  "name": "Acme",\n  "active": true,\n  "tags": [null, 1.5e3]\n}',
  typescript:
    "import { x } from './x'\n// a comment\nexport async function total(rows: Row[], rate = 0.2): Promise<number> {\n  const re = /ab+c/gi\n  return rows.reduce((sum, row) => sum + row.amount * rate, 0) as number\n}\nclass A<T> extends B { private readonly n: T; constructor() { super(); this.n = null!; } }",
  tsx: 'export const Card = ({ title }: { title: string }) => <div className="card" onClick={() => {}}>{title}</div>',
  javascript: "const x = { a: 1, 'b': `t${y}` }; console.log(typeof x === 'object', NaN, undefined)",
  python:
    "import os\n# comment\n@decorator\ndef f(self, n: int = 3) -> str:\n    '''doc'''\n    return f\"{n!r}\" if n > 0 else None\nclass C(Base):\n    pass",
  bash: '#!/bin/bash\n# comment\nfor f in *.csv; do\n  echo "$f ${HOME}" | grep -v foo > /dev/null && exit 1\ndone',
  yaml: '# comment\nname: etlo\nversion: 1.2\nlist:\n  - a\n  - "b"\nflag: true\nanchor: &a { k: v }',
  html: '<!DOCTYPE html>\n<html lang="en">\n  <!-- comment -->\n  <body class="x"><a href="#">link</a> &amp;</body>\n</html>',
  css: '/* comment */\n.card > a:hover, #id { color: #fff; margin: 0 auto !important; --x: 2px; }\n@media (min-width: 600px) { a { width: calc(100% - 1rem) } }',
  markdown:
    '# Heading\n\nSome *em* and **strong** and `code` and [a link](https://x.y).\n\n- item\n1. one\n> quote\n\n```sql\nselect 1\n```',
  diff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old line\n+new line\n context',
}

const CHANGED_FROM_GITHUB = {
  'a regular expression, paler than a string in GitHub’s dark theme, is drawn as a string':
    'dark: #dbedff became #9ecbff',
  'the dark comment is lightened until it reads at 4.5 to 1 on the code surface':
    'dark: #6a737d became #76808a',
  'light foreground follows GitHub Light Default (Primer v2)': 'light: #24292e became #1f2328',
  'light keyword follows GitHub Light Default (Primer v2)': 'light: #d73a49 became #cf222e',
  'light string follows GitHub Light Default (Primer v2)': 'light: #032f62 became #0a3069',
  'light number follows GitHub Light Default (Primer v2)': 'light: #005cc5 became #0550ae',
  'light function follows GitHub Light Default (Primer v2)': 'light: #6f42c1 became #8250df',
  'light comment follows GitHub Light Default (Primer v2)': 'light: #6a737d became #6e7781',
  'light tag follows GitHub Light Default (Primer v2)': 'light: #22863a became #116329',
  'light variable follows GitHub Light Default (Primer v2)': 'light: #e36209 became #953800',
  'light invalid follows GitHub Light Default (Primer v2)': 'light: #b31d28 became #82071e',
}

function stockColor(color: string, appearance: ThemeAppearance) {
  const colors: Record<string, string> = resolveTheme(STOCK_THEME, appearance).colors
  const name = /^var\(--([a-z-]+)\)$/.exec(color)?.[1]
  return (name ? colors[name] : color)?.toLowerCase()
}

function perCharacter(lines: { content: string; color: string }[][]) {
  return lines.flatMap((line) =>
    line.flatMap((token) => token.content.split('').map((char) => ({ char, color: token.color }))),
  )
}

describe('code blocks', () => {
  test('the stock look draws every language but SQL in the colors GitHub’s highlighting themes did', async () => {
    const github = await createHighlighterCore({
      themes: [import('shiki/themes/github-light.mjs'), import('shiki/themes/github-dark.mjs')],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
    const differences = new Set<string>()
    for (const [language, code] of Object.entries(SNIPPETS)) {
      const ours = (await loadTokenizer(language, 'none'))!.tokenize(code).lines
      for (const appearance of ['light', 'dark'] as const) {
        await github.loadLanguage(import(`shiki/langs/${language === 'bash' ? 'shellscript' : language}.mjs`))
        const theirs = github.codeToTokens(code, {
          lang: language === 'bash' ? 'shellscript' : language,
          theme: `github-${appearance}`,
          tokenizeTimeLimit: 0,
        })
        const before = perCharacter(
          theirs.tokens.map((line) =>
            line.map((token) => ({ content: token.content, color: token.color!.toLowerCase() })),
          ),
        )
        const after = perCharacter(
          ours.map((line) =>
            line.map((token) => ({
              content: token.content,
              color: stockColor(token.style.color ?? 'var(--code-foreground)', appearance)!,
            })),
          ),
        )
        expect(after.map(({ char }) => char).join('')).toBe(before.map(({ char }) => char).join(''))
        for (const [index, { char, color }] of before.entries()) {
          if (/\s/.test(char) || after[index]?.color === color) continue
          differences.add(`${appearance}: ${color} became ${after[index]?.color}`)
        }
      }
    }
    expect([...differences].sort()).toEqual(Object.values(CHANGED_FROM_GITHUB).sort())
  }, 30_000)

  test('every color the code theme draws with is a code color role', () => {
    const roles = new Set<string>(COLOR_ROLES.map((role) => role.name))
    const colors = [
      ...Object.values(CODE_THEME.colors ?? {}),
      ...CODE_THEME.settings.flatMap((rule) => (rule.settings.foreground ? [rule.settings.foreground] : [])),
    ]
    const strays = colors.filter((color) => {
      const name = /^var\(--(code(?:-[a-z]+)?)\)$/.exec(color)?.[1]
      return !name || !roles.has(name)
    })
    expect(colors.length).toBeGreaterThan(10)
    expect(strays).toEqual([])
  })

  test('a code block that streams in line by line is colored as if it came whole', async () => {
    const sql = "select count(*) /* a\ncomment */, 'x'\nfrom t\nwhere a = 1"
    for (const language of ['sql', 'typescript']) {
      const tokenizer = (await loadTokenizer(language))!
      const whole = tokenizer.tokenize(sql).lines
      const lines = sql.split('\n')
      let state = tokenizer.tokenize(lines[0]!).state
      const streamed = [tokenizer.tokenize(lines[0]!).lines[0]!]
      for (const line of lines.slice(1)) {
        const next = tokenizer.tokenize(line, state)
        streamed.push(...next.lines)
        state = next.state
      }
      expect(streamed).toEqual(whole)
    }
  })

  test('a language that has no grammar is not colored', async () => {
    expect(await loadTokenizer('cobol')).toBeNull()
  })

  test('the History view’s diff tints added and removed lines from the colors a diff code block draws them in', async () => {
    const [added, removed] = (await loadTokenizer('diff'))!.tokenize('+new line\n-old line').lines

    expect(added!.map((token) => token.style.color)).toEqual(
      added!.map(() => `var(--${CODE_DIFF_THEME.style.created})`),
    )
    expect(removed!.map((token) => token.style.color)).toEqual(
      removed!.map(() => `var(--${CODE_DIFF_THEME.style.deleted})`),
    )
  })
})

const MODEL_SQL = `-- Monthly revenue per owner
with won as (
  select owner, date_trunc('month', closed_at) as month, amount::decimal(12, 2) as amount
  from demo.deal
  where stage = 'won' and amount > 0 /* positive only */
)
select owner, month, sum(amount) as revenue, count(*) filter (where amount >= 1e3) as big,
  coalesce(nullif(owner, ''), 'unknown') as "Owner name", true, null
from won
group by all
qualify row_number() over (partition by owner order by month desc) <= 12`

function editorColors(sql: string) {
  const rules = codeHighlightStyle.module?.getRules() ?? ''
  const style = new Map<string, string>()
  for (const [, name, body] of rules.matchAll(/\.([^\s{]+)\s*\{([^}]*)\}/g)) style.set(name!, body!)
  const colors: string[] = sql.split('').map(() => 'plain')
  highlightTree(DuckDB.language.parser.parse(sql), codeHighlightStyle, (from, to, classes) => {
    const body = classes
      .split(' ')
      .map((name) => style.get(name) ?? '')
      .join(';')
    const color = /color:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? 'plain'
    const italic = /font-style:\s*italic/.test(body) ? ' italic' : ''
    for (let at = from; at < to; at++) colors[at] = color + italic
  })
  return colors
}

function blockColors(lines: CodeToken[][]) {
  return lines.flatMap((line, index) => [
    ...(index > 0 ? ['plain'] : []),
    ...line.flatMap((token) =>
      token.content
        .split('')
        .map(() => (token.style.color ?? 'plain') + (token.style.fontStyle === 'italic' ? ' italic' : '')),
    ),
  ])
}

describe('SQL', () => {
  test('a code block colors a model’s SQL as the SQL editor does, character for character', async () => {
    const block = (await loadTokenizer('sql'))!.tokenize(MODEL_SQL).lines
    const editor = editorColors(MODEL_SQL)

    const differ = MODEL_SQL.split('').flatMap((char, at) =>
      /\s/.test(char) || blockColors(block)[at] === editor[at]
        ? []
        : [`${at} ${char}: ${blockColors(block)[at]} / ${editor[at]}`],
    )
    expect(differ).toEqual([])
  })

  test('each kind of word in SQL has its code color', async () => {
    const block = (await loadTokenizer('sql'))!.tokenize(MODEL_SQL).lines.flat()
    const colorOf = (content: string) => block.find((token) => token.content === content)?.style

    expect(colorOf('-- Monthly revenue per owner')).toEqual({
      color: 'var(--code-comment)',
      fontStyle: 'italic',
    })
    expect(colorOf('select')).toEqual({ color: 'var(--code-keyword)' })
    expect(colorOf('qualify')).toEqual({ color: 'var(--code-keyword)' })
    expect(colorOf('decimal')).toEqual({ color: 'var(--code-keyword)' })
    expect(colorOf("'won'")).toEqual({ color: 'var(--code-string)' })
    expect(colorOf('"Owner name"')).toEqual({ color: 'var(--code-string)' })
    expect(colorOf('1e3')).toEqual({ color: 'var(--code-number)' })
    expect(colorOf('true')).toEqual({ color: 'var(--code-number)' })
    expect(colorOf('date_trunc')).toEqual({ color: 'var(--code-function)' })
    expect(colorOf('count')).toEqual({ color: 'var(--code-function)' })
  })

  test('a column’s name is the code’s plain text, as are the commas and spaces around it', async () => {
    const block = (await loadTokenizer('sql'))!.tokenize(MODEL_SQL).lines.flat()
    const columns = block.filter(
      (token) => /\bowner\b/.test(token.content) && !token.content.startsWith('--'),
    )
    expect(columns.length).toBeGreaterThan(0)
    expect(columns.map((token) => token.style)).toEqual(columns.map(() => ({})))
  })
})
