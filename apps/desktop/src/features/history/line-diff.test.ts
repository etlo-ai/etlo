import { describe, expect, test } from 'bun:test'
import { parseDiffFromFile } from '@pierre/diffs'
import { countLineChanges } from '~/features/history/line-diff'

function pierreCounts(before: string | null, after: string | null) {
  const { hunks } = parseDiffFromFile(
    before === null ? null : { name: 'file.sql', contents: before },
    after === null ? null : { name: 'file.sql', contents: after },
  )
  return {
    added: hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0),
    removed: hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0),
  }
}

describe('countLineChanges', () => {
  test('returns zero when both sides are null', () => {
    expect(countLineChanges(null, null)).toEqual({ added: 0, removed: 0 })
  })

  const cases: { name: string; before: string | null; after: string | null }[] = [
    { name: 'created file with trailing newline', before: null, after: 'a\nb\nc\n' },
    { name: 'deleted file without trailing newline', before: 'a\nb', after: null },
    { name: 'identical files', before: 'select 1\nfrom orders\n', after: 'select 1\nfrom orders\n' },
    { name: 'empty to non-empty', before: '', after: 'line 1\nline 2\n' },
    {
      name: 'middle edit and multi-hunk changes',
      before: 'select\n  id,\n  amount,\n  created_at\nfrom orders\nwhere status = 1\n',
      after:
        'select\n  id,\n  net_amount,\n  tax,\n  created_at\nfrom orders\nwhere status = 2\norder by 1\n',
    },
    {
      name: 'pure reordering and duplicate lines',
      before: 'a\nb\na\nc\nd\n',
      after: 'a\nc\na\nb\ne\n',
    },
  ]

  for (const { name, before, after } of cases) {
    test(`matches @pierre/diffs for ${name}`, () => {
      expect(countLineChanges(before, after)).toEqual(pierreCounts(before, after))
    })
  }
})
