import { afterEach, beforeEach, expect, test } from 'bun:test'
import { MutationObserver, onlineManager, QueryObserver } from '@tanstack/react-query'
import { createQueryClient } from '~/lib/query-client'

const queryClient = createQueryClient()

beforeEach(() => {
  queryClient.mount()
  onlineManager.setOnline(false)
})
const unsubscribes: (() => void)[] = []
afterEach(() => {
  for (const unsubscribe of unsubscribes.splice(0)) unsubscribe()
  queryClient.clear()
  queryClient.unmount()
  onlineManager.setOnline(true)
})

type Outcome = 'paused' | 'answered'

test('while the Mac reports itself offline, a mutation that only calls the desktop bridge runs', async () => {
  const bridgeCall = new MutationObserver(queryClient, { mutationFn: () => Promise.resolve('done') })
  const outcome = new Promise<Outcome>((resolve) => {
    unsubscribes.push(
      bridgeCall.subscribe((result) => {
        if (result.isPaused) resolve('paused')
        if (result.isSuccess) resolve('answered')
      }),
    )
  })
  void bridgeCall.mutate()
  expect(await outcome).toBe('answered')
})

test('while the Mac reports itself offline, a read from the engine runs', async () => {
  const read = new QueryObserver(queryClient, {
    queryKey: ['offline-read'],
    queryFn: () => Promise.resolve('answered'),
  })
  const outcome = new Promise<Outcome>((resolve) => {
    unsubscribes.push(
      read.subscribe((result) => {
        if (result.fetchStatus === 'paused') resolve('paused')
        if (result.isSuccess) resolve('answered')
      }),
    )
  })
  expect(await outcome).toBe('answered')
})

test('a read that failed while offline is made again once the Mac is back online', async () => {
  const queryKey = ['read-over-the-network']
  const read = new QueryObserver(queryClient, {
    queryKey,
    queryFn: () =>
      onlineManager.isOnline() ? Promise.resolve('answered') : Promise.reject(new Error('offline')),
    retry: false,
  })
  const failed = Promise.withResolvers<void>()
  const outcome = Promise.withResolvers<Outcome>()
  unsubscribes.push(
    read.subscribe((result) => {
      if (result.isError) failed.resolve()
      if (result.isSuccess) outcome.resolve('answered')
    }),
  )
  await failed.promise

  onlineManager.setOnline(true)

  expect(await outcome.promise).toBe('answered')
})
