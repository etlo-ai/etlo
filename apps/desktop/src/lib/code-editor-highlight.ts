import { HighlightStyle, type TagStyle } from '@codemirror/language'
import { tagHighlighter, tags as t } from '@lezer/highlight'
import { codeRole, type CodeStyle } from '~/lib/code-colors'

const EDITOR_STYLES: TagStyle[] = [
  { tag: [t.keyword, t.operatorKeyword, t.typeName], color: codeRole('keyword') },
  { tag: [t.string, t.special(t.string)], color: codeRole('string') },
  { tag: [t.number, t.bool, t.null, t.atom], color: codeRole('number') },
  { tag: [t.standard(t.name), t.function(t.variableName)], color: codeRole('function') },
  { tag: [t.lineComment, t.blockComment], color: codeRole('comment'), fontStyle: 'italic' },
  { tag: t.invalid, color: codeRole('invalid') },
]

export const codeHighlightStyle = HighlightStyle.define(EDITOR_STYLES)

export const sqlCodeHighlighter = tagHighlighter(
  EDITOR_STYLES.map(({ tag }, index) => ({ tag, class: `code-${index}` })),
)

export function sqlCodeStyle(classes: string): CodeStyle {
  const style: CodeStyle = {}
  for (const name of classes.split(' ')) {
    const rule = EDITOR_STYLES[Number(name.slice('code-'.length))]
    if (rule?.color) style.color = rule.color
    if (rule?.fontStyle === 'italic') style.fontStyle = 'italic'
  }
  return style
}
