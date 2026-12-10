import type { Completion, CompletionSource } from '@codemirror/autocomplete'
import { keywordCompletionSource, schemaCompletionSource } from '@codemirror/lang-sql'
import { LanguageSupport, syntaxTree } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { DUCKDB_KEYWORDS, DuckDB } from '~/lib/duckdb-dialect'
import type { SqlSchema } from '~/lib/engine'

// CodeMirror: lang-sql's PostgreSQL keyword list, which the DuckDB dialect extends, is long (cobol, xmlagg, …).
const COMMON_KEYWORDS = new Set(
  `select from where group by order having limit offset join left right inner outer full cross on as and or not in is null like ilike between case when then else end distinct union all intersect except with recursive over partition window rows range filter asc desc nulls first last exists cast interval values true false lateral natural ${DUCKDB_KEYWORDS}`.split(
    ' ',
  ),
)

const keywordCompletion = (label: string, type: string): Completion =>
  type === 'variable'
    ? { label, type: 'function' }
    : { label, type, boost: type === 'keyword' && !COMMON_KEYWORDS.has(label) ? -1 : 0 }

function keywordSource(): CompletionSource {
  const keywords = keywordCompletionSource(DuckDB, false, keywordCompletion)
  return (context) => {
    const word = context.matchBefore(/\w*/)
    if (word && context.state.sliceDoc(word.from - 1, word.from) === '.') return null
    return keywords(context)
  }
}

const quoted = (name: string) => (/^[a-z_][a-z0-9_]*$/.test(name) ? name : `"${name.replaceAll('"', '""')}"`)

// CodeMirror: lang-sql's schema completion completes `demo.` to tables and `demo.deal.` or `alias.` to columns,
// and offers only the schemas at the top level.
function topLevelCompletion(schema: SqlSchema, table: string | undefined): CompletionSource {
  const options: Completion[] = [
    ...Object.keys(schema).map((name) => ({
      label: name.slice(name.indexOf('.') + 1),
      displayLabel: name,
      apply: name.split('.').map(quoted).join('.'),
      type: 'class',
      detail: name.startsWith('models.') ? 'model' : 'table',
      boost: 2,
    })),
    ...(table === undefined ? [] : (schema[table] ?? [])).map((column) => ({
      label: column,
      apply: quoted(column),
      type: 'property',
      detail: table,
      boost: 1,
    })),
  ]
  return (context) => {
    const node = syntaxTree(context.state).resolveInner(context.pos, -1)
    if (['String', 'LineComment', 'BlockComment', 'QuotedIdentifier'].includes(node.name)) return null
    const word = context.matchBefore(/\w*/)
    if (!word || (word.from === word.to && !context.explicit)) return null
    if (/[."]/.test(context.state.sliceDoc(word.from - 1, word.from))) return null
    return { from: word.from, options, validFor: /^\w*$/ }
  }
}

export function duckdbSql(schema: SqlSchema, table?: string): Extension {
  return new LanguageSupport(DuckDB.language, [
    DuckDB.language.data.of({ autocomplete: schemaCompletionSource({ dialect: DuckDB, schema }) }),
    DuckDB.language.data.of({ autocomplete: topLevelCompletion(schema, table) }),
    DuckDB.language.data.of({ autocomplete: keywordSource() }),
  ])
}
