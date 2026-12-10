import { expect, test } from 'bun:test'
import { frameQueue } from './chart-size'

function manualFrames() {
  let asked: (() => void)[] = []
  const queue = frameQueue((run) => asked.push(run))
  const frame = () => {
    const due = asked
    asked = []
    for (const run of due) run()
  }
  return { queue, frame, pending: () => asked.length }
}

test('runs one task a frame, in the order they were added', () => {
  const { queue, frame } = manualFrames()
  const ran: string[] = []
  queue.add(() => ran.push('a'))
  queue.add(() => ran.push('b'))
  queue.add(() => ran.push('c'))
  frame()
  expect(ran).toEqual(['a'])
  frame()
  frame()
  expect(ran).toEqual(['a', 'b', 'c'])
})

test('a task added while the last one runs waits for a frame of its own', () => {
  const { queue, frame, pending } = manualFrames()
  const ran: string[] = []
  queue.add(() => ran.push('a'))
  frame()
  queue.add(() => ran.push('b'))
  queue.add(() => ran.push('c'))
  expect(pending()).toBe(1)
  frame()
  expect(ran).toEqual(['a', 'b'])
})

test('a deleted task never runs, and an empty queue asks for no frame', () => {
  const { queue, frame, pending } = manualFrames()
  const ran: string[] = []
  const a = () => ran.push('a')
  queue.add(a)
  queue.delete(a)
  frame()
  expect(ran).toEqual([])
  expect(pending()).toBe(0)
})

test('adding a task again keeps its place', () => {
  const { queue, frame } = manualFrames()
  const ran: string[] = []
  const a = () => ran.push('a')
  queue.add(a)
  queue.add(() => ran.push('b'))
  queue.add(a)
  frame()
  frame()
  frame()
  expect(ran).toEqual(['a', 'b'])
})
