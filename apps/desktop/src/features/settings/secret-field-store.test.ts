import { expect, test } from 'bun:test'
import { createSecretField } from '~/features/settings/secret-field-store'

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve))

test('what is typed in a secret field stays there while a save is in flight', () => {
  const field = createSecretField()
  const pending = deferred()

  field.edit('sk-a')
  field.edit('sk-ab')
  field.submit('sk-ab', () => pending.promise)

  expect(field.getSnapshot()).toBe('sk-ab')
})

test('a secret field clears once its save goes through, including when forgetting', async () => {
  const field = createSecretField()
  field.edit('sk-ab')
  field.submit('sk-ab', () => Promise.resolve())
  await flush()
  expect(field.getSnapshot()).toBe('')

  field.edit('half-typed')
  field.submit(null, () => Promise.resolve())
  await flush()
  expect(field.getSnapshot()).toBe('')
})

test('a secret field keeps its text when a save fails, so it can be corrected and saved again', async () => {
  const field = createSecretField()
  field.edit('sk-ab')
  field.submit('sk-ab', () => Promise.reject(new Error('refused')))
  await flush()

  expect(field.getSnapshot()).toBe('sk-ab')
})

test('text typed while a save is in flight clears when that save goes through', async () => {
  const field = createSecretField()
  const first = deferred()

  field.edit('sk-ab')
  field.submit('sk-ab', () => first.promise)
  field.edit('sk-abc')
  first.resolve()
  await flush()

  expect(field.getSnapshot()).toBe('')
})

test('an earlier save going through leaves a newer failed save in the field', async () => {
  const field = createSecretField()
  const first = deferred()
  const second = deferred()

  field.edit('sk-a')
  field.submit('sk-a', () => first.promise)
  field.edit('sk-b')
  field.submit('sk-b', () => second.promise)

  first.resolve()
  second.reject(new Error('refused'))
  await flush()

  expect(field.getSnapshot()).toBe('sk-b')
})
