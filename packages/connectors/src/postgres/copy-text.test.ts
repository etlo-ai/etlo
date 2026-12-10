import { expect, test } from 'bun:test'
import { Duplex } from 'node:stream'
import type { Connection } from 'pg'
import { CopyTextRows } from './copy-text.ts'
import { copyBoth } from './pg-copy-both.ts'

const bytes = (text: string) => Buffer.from(text, 'utf8')

test('each line is a row of tab-separated values, and \\N is NULL', () => {
  const rows = new CopyTextRows()
  expect(rows.push(bytes('1\tAda\t\\N\n2\t\t3.5\n'))).toEqual([
    ['1', 'Ada', null],
    ['2', '', '3.5'],
  ])
  rows.end()
})

test("Postgres' escapes are read back to the characters they stand for", () => {
  const rows = new CopyTextRows()
  expect(rows.push(bytes('a\\tb\\nc\\\\d\\re\\bf\\fg\\vh\t\\101\\x42\\\\N\n'))).toEqual([
    ['a\tb\nc\\d\re\bf\fg\vh', 'AB\\N'],
  ])
})

test('a row split across chunks, even inside a character, comes out whole', () => {
  const text = bytes('1\tnaïve café 🐘\n2\tzwei\n')
  const rows = new CopyTextRows()
  const seen = []
  for (let i = 0; i < text.length; i += 3) seen.push(...rows.push(text.subarray(i, i + 3)))
  rows.end()
  expect(seen).toEqual([
    ['1', 'naïve café 🐘'],
    ['2', 'zwei'],
  ])
})

test('a stream that ends inside a row fails rather than drop it', () => {
  const rows = new CopyTextRows()
  rows.push(bytes('1\tAda'))
  expect(() => rows.end()).toThrow('ended inside a row')
})

function frame(code: string, body: Buffer) {
  const header = Buffer.alloc(5)
  header.write(code, 0, 'latin1')
  header.writeUInt32BE(body.length + 4, 1)
  return Buffer.concat([header, body])
}

test("the messages after the server's CopyDone go to pg once, though they arrive as a chunk of their own beside it", async () => {
  const COPY_BOTH_RESPONSE = frame('W', Buffer.from([0, 0, 0]))
  const COPY_DONE = frame('c', Buffer.alloc(0))
  const AFTER_THE_COPY = Buffer.concat([
    frame('C', Buffer.from('COPY 0\0')),
    frame('C', Buffer.from('START_REPLICATION\0')),
    frame('Z', Buffer.from('I')),
  ])
  const stream = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      done()
    },
  })
  const toPg: Buffer[] = []
  stream.on('data', (chunk: Buffer) => toPg.push(chunk))
  const copy = copyBoth('START_REPLICATION SLOT "s" LOGICAL 0/0', {
    alignOnCopyDataFrame: true,
    readableObjectMode: true,
  })
  const copying = new Promise((resolve) => copy.once('data', resolve))
  const ended = new Promise((resolve) => copy.once('end', resolve))
  const connection: Pick<Connection, 'stream' | 'query'> = {
    stream: stream as Connection['stream'],
    query() {},
  }
  copy.submit(connection as Connection)
  stream.push(COPY_BOTH_RESPONSE)
  stream.push(frame('d', Buffer.from('k')))
  await copying

  const pgHeard = new Promise((resolve) => stream.once('data', resolve))
  stream.push(COPY_DONE)
  stream.push(AFTER_THE_COPY)
  await Promise.all([ended, pgHeard])

  expect(Buffer.concat(toPg)).toEqual(AFTER_THE_COPY)
})
