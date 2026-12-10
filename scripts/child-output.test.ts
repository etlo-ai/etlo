import { expect, test } from 'bun:test'
import { textUntilExited } from './child-output'

const MEGABYTE = 1024 * 1024

function streamOf(chunks: Uint8Array[], close: boolean): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      if (close) controller.close()
    },
  })
}

test('all a command printed is read, however much', async () => {
  const payload = new Uint8Array(MEGABYTE).fill('x'.charCodeAt(0))
  const printed = await textUntilExited(streamOf([payload], true), {
    exited: Promise.resolve(0),
    afterExitMs: 5_000,
  })

  expect(printed.length).toBe(MEGABYTE)
})

test('a child the command left running, holding its output open, is not waited for', async () => {
  const encoded = new TextEncoder().encode('done\n')
  const printed = await textUntilExited(streamOf([encoded], false), {
    exited: Promise.resolve(0),
    afterExitMs: 20,
  })

  expect(printed).toBe('done\n')
})

test('all a command printed before it exited is read, though a child it left running holds its output open', async () => {
  const payload = new Uint8Array(MEGABYTE).fill('x'.charCodeAt(0))
  const tail = new TextEncoder().encode('end\n')
  const printed = await textUntilExited(streamOf([payload, tail], false), {
    exited: Promise.resolve(0),
    afterExitMs: 20,
  })

  expect(printed.length).toBe(MEGABYTE + 'end\n'.length)
  expect(printed.endsWith('xend\n')).toBe(true)
})

test('output that ends inside a character keeps a mark where it was cut', async () => {
  const cut = new Uint8Array([0x6f, 0x6b, 0xf0, 0x9f])
  const printed = await textUntilExited(streamOf([cut], true), {
    exited: Promise.resolve(0),
    afterExitMs: 5_000,
  })

  expect(printed).toBe('ok\uFFFD')
})
