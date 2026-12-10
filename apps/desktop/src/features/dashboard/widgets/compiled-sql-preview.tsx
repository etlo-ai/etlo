import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockLine,
} from '~/components/ui/code-block'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { formatSql } from '~/lib/format-sql'

export function CompiledSqlPreview({ sql: raw }: { sql: string }) {
  const sql = formatSql(raw.trim())
  const lines = useHighlightedCode(sql, 'sql')
  if (!sql) return null
  return (
    <CodeBlock size="sm">
      <CodeBlockActions>
        <CodeBlockCopyButton value={sql} />
      </CodeBlockActions>
      <CodeBlockContent lineNumbers className="max-h-40">
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}
