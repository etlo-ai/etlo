import { describe, expect, test } from 'bun:test'
import { QueryCapReached, QuerySlots } from './query-slots.ts'

function held() {
  let release = () => {}
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, work: () => done }
}

describe('the query slots of access tokens', () => {
  test('refuse a third query of one token at once, and leave another token its own slots', async () => {
    const slots = new QuerySlots(2)
    const first = held()
    const second = held()
    const running = [slots.run('a', first.work), slots.run('a', second.work)]

    await expect(slots.run('a', async () => 'third')).rejects.toBeInstanceOf(QueryCapReached)
    expect(await slots.run('b', async () => 'other token')).toBe('other token')

    first.release()
    second.release()
    await Promise.all(running)
  })

  test('are given back when a query answers and when it fails', async () => {
    const slots = new QuerySlots(2)
    const failing = async () => {
      throw new Error('broken query')
    }

    expect(await slots.run('a', async () => 1)).toBe(1)
    await expect(slots.run('a', failing)).rejects.toThrow('broken query')
    await expect(slots.run('a', failing)).rejects.toThrow('broken query')

    const first = held()
    const second = held()
    const running = [slots.run('a', first.work), slots.run('a', second.work)]
    await expect(slots.run('a', async () => 'third')).rejects.toBeInstanceOf(QueryCapReached)
    first.release()
    await running[0]
    expect(await slots.run('a', async () => 'after one answered')).toBe('after one answered')
    second.release()
    await running[1]
  })
})
