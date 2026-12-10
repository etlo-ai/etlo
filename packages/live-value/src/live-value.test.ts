import { describe, expect, test } from 'bun:test'
import { liveValuesIn, printLiveValue, readLiveValue } from './index'

const sources = (markdown: string) => liveValuesIn(markdown).map((found) => found.source)

describe('the five forms', () => {
  test('each is read out of a sentence', () => {
    expect(readLiveValue('{{revenue_kpi.value}}')).toEqual({
      kind: 'column',
      widget: 'revenue_kpi',
      column: 'value',
      row: 'last',
    })
    expect(readLiveValue('{{by_region.region: first}}')).toEqual({
      kind: 'column',
      widget: 'by_region',
      column: 'region',
      row: 'first',
    })
    expect(readLiveValue('{{revenue_kpi.change}}')).toEqual({
      kind: 'change',
      widget: 'revenue_kpi',
      row: 'last',
    })
    expect(readLiveValue('{{revenue_kpi.comparison}}')).toEqual({ kind: 'comparison', widget: 'revenue_kpi' })
    expect(readLiveValue('{{region}}')).toEqual({ kind: 'filter', filter: 'region' })
  })

  test('each prints back as it was written', () => {
    const written = [
      '{{revenue_kpi.value}}',
      '{{by_region.region: first}}',
      '{{revenue_kpi.change}}',
      '{{revenue_kpi.change: first}}',
      '{{revenue_kpi.comparison}}',
      '{{region}}',
    ]
    for (const source of written) {
      const reference = readLiveValue(source)
      if (reference.kind === 'malformed') throw new Error(`${source}: ${reference.problem}`)
      expect(printLiveValue(reference)).toBe(source)
    }
  })

  test('spaces inside the braces are allowed', () => {
    expect(readLiveValue('{{ by_region.region : first }}')).toEqual(
      readLiveValue('{{by_region.region: first}}'),
    )
  })
})

describe('in Markdown', () => {
  test('a live value is found in a heading, bold text, a list item, a link and a table cell', () => {
    const markdown = [
      '# Revenue {{revenue_kpi.value}}',
      'A **bold {{a.b}}** word',
      '- {{by_region.region: first}} leads',
      'See [{{revenue_kpi.change}}](https://example.com)',
      '| region | lead |',
      '| --- | --- |',
      '| {{region}} | x |',
    ].join('\n')
    expect(sources(markdown)).toEqual([
      '{{revenue_kpi.value}}',
      '{{a.b}}',
      '{{by_region.region: first}}',
      '{{revenue_kpi.change}}',
      '{{region}}',
    ])
  })

  test('each is found where it was written', () => {
    const markdown = 'Up {{a.b}} and {{c}}'
    for (const found of liveValuesIn(markdown)) {
      expect(markdown.slice(found.start, found.start + found.source.length)).toBe(found.source)
    }
  })

  test('escaped braces are text', () => {
    expect(sources('Write \\{\\{region}} to read a filter')).toEqual([])
    expect(sources('\\{{a.b}}')).toEqual([])
  })

  test('braces in code are code', () => {
    expect(sources('The SQL holds `{{period: closed_at}}`')).toEqual([])
    expect(sources('``a ` {{x.y}}``')).toEqual([])
    expect(sources('```sql\nwhere {{period: day}}\n```\nthen {{a.b}}')).toEqual(['{{a.b}}'])
    expect(sources('~~~\n{{x}}\n~~~')).toEqual([])
  })

  test('braces in a code block indented four spaces or a tab are code, and the prose after it is read', () => {
    expect(sources('The SQL:\n\n    where {{period: day}}\n\n    and {{owner}}\n\nthen {{a.b}}')).toEqual([
      '{{a.b}}',
    ])
    expect(sources('    {{x}}')).toEqual([])
    expect(sources('Before\n\n\t{{x}}\nafter {{a.b}}')).toEqual(['{{a.b}}'])
  })

  test('an indented line that continues a paragraph or a list item is not code', () => {
    expect(sources('A sentence\n    {{a.b}} goes on')).toEqual(['{{a.b}}'])
    expect(sources('- an item\n\n    {{a.b}} in the item')).toEqual(['{{a.b}}'])
    expect(sources('1. one\n2. two\n\n    {{a.b}} in two')).toEqual(['{{a.b}}'])
    expect(sources('- an item\n\nProse\n\n    {{x}}')).toEqual([])
  })

  test("a link's destination is not read", () => {
    expect(sources('[the docs](https://example.com/{{x}})')).toEqual([])
  })

  test('a lone backtick does not hide what follows', () => {
    expect(sources('a ` b {{a.b}}')).toEqual(['{{a.b}}'])
  })

  test('a code span ends with its paragraph, so a backtick in the next one does not close it', () => {
    const markdown = 'Names have no ` in them.\n\nRevenue is {{kpi.value}}, up from `last`.'
    expect(sources(markdown)).toEqual(['{{kpi.value}}'])
    expect(sources('A ` and\n{{a.b}} then `')).toEqual([])
  })

  test('a live value does not span lines', () => {
    expect(sources('{{a.\nb}}')).toEqual([])
  })
})

describe('a malformed live value', () => {
  test('is found with its text kept, so a save never loses what was typed', () => {
    expect(sources('{{revenue kpi}} and {{a.b: middle}} and {{}}')).toEqual([
      '{{revenue kpi}}',
      '{{a.b: middle}}',
      '{{}}',
    ])
  })

  test('says what is wrong with it', () => {
    const problem = (source: string) => {
      const reference = readLiveValue(source)
      return reference.kind === 'malformed' ? reference.problem : null
    }
    expect(problem('{{}}')).toContain('empty')
    expect(problem('{{revenue kpi}}')).toContain('"revenue kpi"')
    expect(problem('{{a.b: middle}}')).toContain('": first"')
    expect(problem('{{region: first}}')).toContain('filter')
    expect(problem('{{a."Total Revenue"}}')).toContain('alias')
    expect(problem('{{a.b.c}}')).toContain('alias')
    expect(problem('{{a.b: first: last}}')).not.toBeNull()
  })

  test('a column that is not a plain name keeps the widget it names, so the writer can be told its columns', () => {
    expect(readLiveValue('{{by_region."Total Revenue": first}}')).toMatchObject({
      kind: 'malformed',
      widget: 'by_region',
      unreadable: 'column',
    })
  })
})
