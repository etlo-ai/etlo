import type { ThemeRegistrationRaw } from 'shiki/core'

export interface CodeStyle {
  color?: string
  fontStyle?: 'italic'
  fontWeight?: 'bold'
  textDecoration?: string
}

export function codeRole(
  name:
    | 'foreground'
    | 'keyword'
    | 'string'
    | 'number'
    | 'function'
    | 'comment'
    | 'tag'
    | 'variable'
    | 'invalid',
) {
  return `var(--code-${name})`
}

type Rule = [scopes: string[], color: Parameters<typeof codeRole>[0] | undefined, fontStyle?: string]

const RULES: Rule[] = [
  [['comment', 'punctuation.definition.comment', 'string.comment'], 'comment', 'italic'],
  [
    [
      'constant',
      'entity.name.constant',
      'variable.other.constant',
      'variable.other.enummember',
      'variable.language',
    ],
    'number',
  ],
  [['entity', 'entity.name'], 'function'],
  [['variable.parameter.function'], 'foreground'],
  [['entity.name.tag'], 'tag'],
  [['keyword'], 'keyword'],
  [['storage', 'storage.type'], 'keyword'],
  [['storage.modifier.package', 'storage.modifier.import', 'storage.type.java'], 'foreground'],
  [['string', 'punctuation.definition.string', 'string punctuation.section.embedded source'], 'string'],
  [['support'], 'number'],
  [['meta.property-name'], 'number'],
  [['variable'], 'variable'],
  [['variable.other'], 'foreground'],
  [['invalid.broken', 'invalid.deprecated', 'invalid.illegal', 'invalid.unimplemented'], 'invalid', 'italic'],
  [['message.error'], 'invalid'],
  [['string variable'], 'number'],
  [['source.regexp', 'string.regexp'], 'string'],
  [
    [
      'string.regexp.character-class',
      'string.regexp constant.character.escape',
      'string.regexp source.ruby.embedded',
      'string.regexp string.regexp.arbitrary-repitition',
    ],
    'string',
  ],
  [['string.regexp constant.character.escape'], 'tag', 'bold'],
  [['support.constant'], 'number'],
  [['support.variable'], 'number'],
  [['meta.module-reference'], 'number'],
  [['punctuation.definition.list.begin.markdown'], 'variable'],
  [['markup.heading', 'markup.heading entity.name'], 'number', 'bold'],
  [['markup.quote'], 'tag'],
  [['markup.italic'], 'foreground', 'italic'],
  [['markup.bold'], 'foreground', 'bold'],
  [['markup.underline'], undefined, 'underline'],
  [['markup.strikethrough'], undefined, 'strikethrough'],
  [['markup.inline.raw'], 'number'],
  [['markup.deleted', 'meta.diff.header.from-file', 'punctuation.definition.deleted'], 'invalid'],
  [['markup.inserted', 'meta.diff.header.to-file', 'punctuation.definition.inserted'], 'tag'],
  [['markup.changed', 'punctuation.definition.changed'], 'variable'],
  [['meta.diff.range'], 'function', 'bold'],
  [['meta.diff.header'], 'number'],
  [['meta.separator'], 'number', 'bold'],
  [['meta.output'], 'number'],
  [['constant.other.reference.link', 'string.other.link'], 'string', 'underline'],
]

const ANSI: Record<string, Parameters<typeof codeRole>[0]> = {
  Black: 'foreground',
  Red: 'keyword',
  Green: 'tag',
  Yellow: 'variable',
  Blue: 'number',
  Magenta: 'function',
  Cyan: 'string',
  White: 'comment',
}

export const CODE_THEME: ThemeRegistrationRaw = {
  name: 'etlo-code',
  type: 'light',
  colors: {
    'editor.foreground': codeRole('foreground'),
    'editor.background': 'var(--code)',
    ...Object.fromEntries(
      Object.entries(ANSI).flatMap(([name, color]) => [
        [`terminal.ansi${name}`, codeRole(color)],
        [`terminal.ansiBright${name}`, codeRole(color)],
      ]),
    ),
  },
  settings: RULES.map(([scope, color, fontStyle]) => ({
    scope,
    settings: { ...(color && { foreground: codeRole(color) }), ...(fontStyle && { fontStyle }) },
  })),
}

// @pierre/diffs: a token type not named here takes the color of the nearest named one above it, `keyword` for
// `keyword.control`.
const DIFF_SYNTAX: Record<string, { color: string; font_style?: 'italic'; font_weight?: number }> = {
  comment: { color: 'code-comment', font_style: 'italic' },
  keyword: { color: 'code-keyword' },
  preproc: { color: 'code-keyword' },
  type: { color: 'code-keyword' },
  string: { color: 'code-string' },
  'string.escape': { color: 'code-number' },
  'string.special.symbol': { color: 'code-number' },
  link_text: { color: 'code-string' },
  link_uri: { color: 'code-string' },
  number: { color: 'code-number' },
  boolean: { color: 'code-number' },
  constant: { color: 'code-number' },
  enum: { color: 'code-number' },
  property: { color: 'code-number' },
  'variable.special': { color: 'code-number' },
  function: { color: 'code-function' },
  constructor: { color: 'code-function' },
  attribute: { color: 'code-function' },
  'selector.class': { color: 'code-function' },
  'selector.id': { color: 'code-function' },
  tag: { color: 'code-tag' },
  selector: { color: 'code-tag' },
  'diff.plus': { color: 'code-tag' },
  'diff.minus': { color: 'code-invalid' },
  'punctuation.list_marker': { color: 'code-variable' },
  title: { color: 'code-number', font_weight: 700 },
  emphasis: { color: 'code-foreground', font_style: 'italic' },
  'emphasis.strong': { color: 'code-foreground', font_weight: 700 },
  ...Object.fromEntries(
    [
      'none',
      'embedded',
      'label',
      'namespace',
      'operator',
      'predictive',
      'primary',
      'punctuation',
      'text.jsx',
      'text.literal',
      'variable',
      'variant',
      'hint',
    ].map((name) => [name, { color: 'code-foreground' }]),
  ),
}

export const CODE_DIFF_THEME_NAME = 'etlo-code'

// @pierre/diffs: a theme is a Zed theme, and under `cssVariables: { prefix: '--' }` each color is the name of a
// CSS variable (`code` is `var(--code)`); `created` and `deleted` tint added and removed lines.
export const CODE_DIFF_THEME = {
  name: CODE_DIFF_THEME_NAME,
  appearance: 'light',
  cssVariables: { prefix: '--' },
  style: {
    background: 'code',
    'editor.background': 'code',
    'editor.foreground': 'code-foreground',
    text: 'code-foreground',
    created: 'code-tag',
    deleted: 'code-invalid',
    modified: 'code-number',
    ...Object.fromEntries(
      Object.entries(ANSI).flatMap(([name, color]) => [
        [`terminal.ansi.${name.toLowerCase()}`, `code-${color}`],
        [`terminal.ansi.bright_${name.toLowerCase()}`, `code-${color}`],
      ]),
    ),
    syntax: DIFF_SYNTAX,
  },
} as const
