import { expect, test } from 'bun:test'
import { highlightedSoFar, NOTHING_HIGHLIGHTED } from '~/lib/highlighted-so-far'

function fakeHighlighter() {
  const asked: { code: string; after: number | undefined }[] = []
  return {
    asked,
    highlight(code: string, state?: number) {
      asked.push({ code, after: state })
      const lines = code.split('\n').map((line) => line.toUpperCase())
      return { lines, state: (state ?? 0) + lines.length }
    },
  }
}

test('without a highlighter nothing is highlighted', () => {
  expect(highlightedSoFar(NOTHING_HIGHLIGHTED, null, 'select 1\nfrom t\n')).toBe(NOTHING_HIGHLIGHTED)
})

test('the complete lines are highlighted, and the line still being written is left for the render', () => {
  const highlighter = fakeHighlighter()
  const done = highlightedSoFar(NOTHING_HIGHLIGHTED, highlighter, 'select 1\nfrom t\nwhe')
  expect(done.lines).toEqual(['SELECT 1', 'FROM T'])
  expect(done.text).toBe('select 1\nfrom t\n')
  expect(highlighter.asked).toEqual([{ code: 'select 1\nfrom t', after: undefined }])
})

test('as code streams in, only the new lines are highlighted, from where the last ones left off', () => {
  const highlighter = fakeHighlighter()
  const first = highlightedSoFar(NOTHING_HIGHLIGHTED, highlighter, 'select 1\nfrom t\nwhe')
  const second = highlightedSoFar(first, highlighter, 'select 1\nfrom t\nwhere x\norder')
  expect(second.lines).toEqual(['SELECT 1', 'FROM T', 'WHERE X'])
  expect(highlighter.asked.at(-1)).toEqual({ code: 'where x', after: 2 })
})

test('code with no new complete line gives back what was done, the same object', () => {
  const highlighter = fakeHighlighter()
  const first = highlightedSoFar(NOTHING_HIGHLIGHTED, highlighter, 'select 1\nfr')
  expect(highlightedSoFar(first, highlighter, 'select 1\nfrom')).toBe(first)
  expect(highlighter.asked).toHaveLength(1)
})

test('code that no longer starts with what was done is highlighted from its first line', () => {
  const highlighter = fakeHighlighter()
  const first = highlightedSoFar(NOTHING_HIGHLIGHTED, highlighter, 'select 1\nfrom t\n')
  const edited = highlightedSoFar(first, highlighter, 'select 2\nfrom t\n')
  expect(edited.lines).toEqual(['SELECT 2', 'FROM T'])
  expect(highlighter.asked.at(-1)).toEqual({ code: 'select 2\nfrom t', after: undefined })
})

test('another highlighter starts over, and none drops what was done', () => {
  const sql = fakeHighlighter()
  const json = fakeHighlighter()
  const first = highlightedSoFar(NOTHING_HIGHLIGHTED, sql, 'a\nb\n')
  const other = highlightedSoFar(first, json, 'a\nb\n')
  expect(other.highlighter).toBe(json)
  expect(json.asked).toEqual([{ code: 'a\nb', after: undefined }])
  expect(highlightedSoFar(first, null, 'a\nb\n').lines).toEqual([])
})
