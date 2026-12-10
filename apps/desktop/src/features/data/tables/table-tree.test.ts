import { expect, test } from 'bun:test'
import { childDisplayParts, groupTableTree, tableTree, type TreeStream } from './table-tree'

const tables = (...entries: string[]) =>
  entries.map((entry) => {
    const [name, stream] = entry.split(':')
    return { name: `src.${name}`, stream: stream ?? null }
  })

function drawn(rows: ReturnType<typeof tableTree<{ name: string; stream: string | null }>>) {
  return rows.map((row) => `${'  '.repeat(row.depth)}${row.table.name} ${row.kind} ${row.quiet}`)
}

test("a stream's child tables sit under its table, muting the stream's prefix", () => {
  const streams: TreeStream[] = [{ name: 'available_set' }, { name: 'set' }, { name: 'card' }]
  const rows = tableTree(
    'src',
    tables(
      'available_set:available_set',
      'card:card',
      'card_all_part:card',
      'card_card_face:card',
      'set:set',
    ),
    streams,
  )
  expect(drawn(rows)).toEqual([
    'src.available_set table src.',
    'src.card table src.',
    '  src.card_all_part child-table src.card_',
    '  src.card_card_face child-table src.card_',
    'src.set table src.',
  ])
})

test('a stream read per record of another sits under it, after its child tables, with its own subtree', () => {
  const streams: TreeStream[] = [
    { name: 'repo' },
    { name: 'issue', parent: 'repo' },
    { name: 'issue_comment', parent: 'issue' },
  ]
  const rows = tableTree(
    'src',
    tables(
      'issue:issue',
      'issue_comment:issue_comment',
      'issue_comment_reaction:issue_comment',
      'issue_label:issue',
      'repo:repo',
      'repo__current:repo',
    ),
    streams,
  )
  expect(drawn(rows)).toEqual([
    'src.repo table src.',
    'src.repo__current table src.',
    '  src.issue child-stream src.',
    '    src.issue_label child-table src.issue_',
    '    src.issue_comment child-stream src.',
    '      src.issue_comment_reaction child-table src.issue_comment_',
  ])
})

test('a stream with no table yet lifts what hangs under it to its level', () => {
  const streams: TreeStream[] = [{ name: 'issue' }, { name: 'issue_comment', parent: 'issue' }]
  expect(drawn(tableTree('src', tables('issue_comment:issue_comment'), streams))).toEqual([
    'src.issue_comment child-stream src.',
  ])
})

test('with no stream list, child tables still sit under their stream; a table no stream owns stays flat', () => {
  expect(drawn(tableTree('src', tables('deal:deal', 'deal_stage:deal'), null))).toEqual([
    'src.deal table src.',
    '  src.deal_stage child-table src.deal_',
  ])
  expect(drawn(tableTree('src', tables('legacy', 'card:card'), [{ name: 'card' }]))).toEqual([
    'src.legacy table src.',
    'src.card table src.',
  ])
})

test('a loop of parents still lists every table once', () => {
  const streams: TreeStream[] = [
    { name: 'a', parent: 'b' },
    { name: 'b', parent: 'a' },
  ]
  expect(tableTree('src', tables('a:a', 'b:b'), streams)).toHaveLength(2)
})

test('groupTableTree nests child tables under their root and childDisplayParts strips redundant source prefix', () => {
  const rows = tableTree(
    'mtg',
    tables('card:card', 'card_artist_id:card', 'card_color:card', 'set:set').map((t) => ({
      ...t,
      name: t.name.replace(/^src\./, 'mtg.'),
    })),
    [{ name: 'card' }, { name: 'set' }],
  )
  const groups = groupTableTree(rows)
  expect(groups).toHaveLength(2)
  expect(groups[0]?.root.table.name).toBe('mtg.card')
  expect(groups[0]?.children.map((c) => childDisplayParts('mtg', c))).toEqual([
    { muted: 'card_', main: 'artist_id' },
    { muted: 'card_', main: 'color' },
  ])
  expect(groups[1]?.root.table.name).toBe('mtg.set')
  expect(groups[1]?.children).toEqual([])
})
