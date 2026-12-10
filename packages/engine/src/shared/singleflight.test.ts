import { describe, expect, test } from 'bun:test'
import { AbortableSingleflight } from './singleflight.ts'

describe('AbortableSingleflight', () => {
  test('coalesces concurrent callers under one key into a single work invocation', async () => {
    const sf = new AbortableSingleflight<string>('aborted')
    let calls = 0
    let release!: (value: string) => void
    const work = () => {
      calls++
      return new Promise<string>((resolve) => {
        release = resolve
      })
    }

    const p1 = sf.run('k1', undefined, work)
    const p2 = sf.run('k1', undefined, work)
    const p3 = sf.run('k1', undefined, work)
    expect(calls).toBe(1)

    release('done')
    expect(await Promise.all([p1, p2, p3])).toEqual(['done', 'done', 'done'])

    const p4 = sf.run('k1', undefined, async () => {
      calls++
      return 'second'
    })
    expect(await p4).toBe('second')
    expect(calls).toBe(2)
  })

  test('aborting one caller does not abort shared work while another waits, and aborting all aborts shared work', async () => {
    const sf = new AbortableSingleflight<string>('aborted')
    let sharedAborted = false
    let release!: (value: string) => void

    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = sf.run('k', c1.signal, (signal) => {
      signal.addEventListener('abort', () => {
        sharedAborted = true
      })
      return new Promise<string>((resolve) => {
        release = resolve
      })
    })
    const p2 = sf.run('k', c2.signal, () => Promise.resolve('should-not-run'))

    c1.abort()
    expect(await p1).toBe('aborted')
    expect(sharedAborted).toBe(false)

    release('ok')
    expect(await p2).toBe('ok')
    expect(sharedAborted).toBe(false)

    let soloAborted = false
    const c3 = new AbortController()
    const p3 = sf.run('k-solo', c3.signal, (signal) => {
      return new Promise<string>((resolve) => {
        signal.addEventListener('abort', () => {
          soloAborted = true
          resolve('aborted')
        })
      })
    })
    c3.abort()
    expect(await p3).toBe('aborted')
    expect(soloAborted).toBe(true)
  })
})
