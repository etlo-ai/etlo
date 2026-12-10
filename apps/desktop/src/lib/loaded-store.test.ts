import { expect, test } from 'bun:test'
import { createLoadedStore } from '~/lib/loaded-store'

function fakeLoader() {
  const loads: { key: string; land: (value: string | null) => Promise<void>; fail: () => Promise<void> }[] =
    []
  const load = (key: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<string | null>()
    const heard = () =>
      promise.then(
        () => {},
        () => {},
      )
    loads.push({
      key,
      land: (value) => {
        resolve(value)
        return heard()
      },
      fail: () => {
        reject(new Error('offline'))
        return heard()
      },
    })
    return promise
  }
  return { loads, load }
}

test('what was asked for is read once it has loaded, and listeners hear it land', async () => {
  const loader = fakeLoader()
  const store = createLoadedStore(loader.load)
  let heard = 0
  store.subscribe(() => heard++)

  store.ask('sql')
  expect(store.read('sql')).toBeUndefined()
  expect(heard).toBe(0)

  await loader.loads[0]!.land('the sql grammar')
  expect(store.read('sql')).toBe('the sql grammar')
  expect(heard).toBe(1)
})

test('a key is loaded once, however often it is asked for while it loads and after', async () => {
  const loader = fakeLoader()
  const store = createLoadedStore(loader.load)
  store.ask('sql')
  store.ask('sql')
  await loader.loads[0]!.land('the sql grammar')
  store.ask('sql')
  expect(loader.loads.map((load) => load.key)).toEqual(['sql'])
})

test('a key the loader has nothing for reads null, which is told apart from not loaded yet', async () => {
  const loader = fakeLoader()
  const store = createLoadedStore(loader.load)
  store.ask('klingon')
  await loader.loads[0]!.land(null)
  expect(store.read('klingon')).toBeNull()
  store.ask('klingon')
  expect(loader.loads).toHaveLength(1)
})

test('a load that failed leaves the key not loaded, and asking again loads it', async () => {
  const loader = fakeLoader()
  const store = createLoadedStore(loader.load)
  let heard = 0
  store.subscribe(() => heard++)

  store.ask('sql')
  await loader.loads[0]!.fail()
  expect(store.read('sql')).toBeUndefined()
  expect(heard).toBe(0)

  store.ask('sql')
  await loader.loads[1]!.land('the sql grammar')
  expect(store.read('sql')).toBe('the sql grammar')
})

test('a listener that left hears nothing more', async () => {
  const loader = fakeLoader()
  const store = createLoadedStore(loader.load)
  let heard = 0
  store.subscribe(() => heard++)()
  store.ask('sql')
  await loader.loads[0]!.land('the sql grammar')
  expect(heard).toBe(0)
})
