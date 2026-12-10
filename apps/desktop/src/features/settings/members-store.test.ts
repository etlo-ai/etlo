import { expect, test } from 'bun:test'
import {
  canSendInvite,
  createInviteForm,
  createMemberRemoval,
  type InviteFormState,
} from '~/features/settings/members-store'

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

test('member removal confirmation stays open while pending, closes on success, and stays open on failure', async () => {
  const removal = createMemberRemoval()
  expect(removal.getSnapshot()).toBe(false)

  removal.open()
  expect(removal.getSnapshot()).toBe(true)

  const failing = deferred()
  removal.confirm(() => failing.promise)
  expect(removal.getSnapshot()).toBe(true)

  failing.reject(new Error('refused'))
  await flush()
  expect(removal.getSnapshot()).toBe(true)

  const succeeding = deferred()
  removal.confirm(() => succeeding.promise)
  expect(removal.getSnapshot()).toBe(true)

  succeeding.resolve()
  await flush()
  expect(removal.getSnapshot()).toBe(false)
})

test('member removal confirmation can be dismissed directly', () => {
  const removal = createMemberRemoval()
  removal.open()
  removal.setOpen(false)
  expect(removal.getSnapshot()).toBe(false)
})

test('invite form starts empty as member and ignores blank submissions', () => {
  const form = createInviteForm()
  const sent: InviteFormState[] = []

  expect(form.getSnapshot()).toEqual({ email: '', role: 'member' })
  expect(canSendInvite(form.getSnapshot())).toBe(false)

  form.editEmail('   ')
  expect(canSendInvite(form.getSnapshot())).toBe(false)
  form.submit((invite) => {
    sent.push(invite)
    return Promise.resolve()
  })

  expect(sent).toEqual([])
})

test('invite form sends trimmed email and chosen role, clears email on success, and keeps chosen role', async () => {
  const form = createInviteForm()
  const sent: InviteFormState[] = []

  form.editEmail('  ada@example.com ')
  form.chooseRole('admin')
  expect(canSendInvite(form.getSnapshot())).toBe(true)

  form.submit((invite) => {
    sent.push(invite)
    return Promise.resolve()
  })
  await flush()

  expect(sent).toEqual([{ email: 'ada@example.com', role: 'admin' }])
  expect(form.getSnapshot()).toEqual({ email: '', role: 'admin' })
})

test('invite form keeps email when sending fails so it can be fixed and retried', async () => {
  const form = createInviteForm()

  form.editEmail('ada@example.com')
  form.submit(() => Promise.reject(new Error('already invited')))
  await flush()

  expect(form.getSnapshot()).toEqual({ email: 'ada@example.com', role: 'member' })
})

test('an earlier invite succeeding does not clear a newer failed invite', async () => {
  const form = createInviteForm()
  const first = deferred()
  const second = deferred()

  form.editEmail('first@example.com')
  form.submit(() => first.promise)
  form.editEmail('second@example.com')
  form.submit(() => second.promise)

  first.resolve()
  second.reject(new Error('refused'))
  await flush()

  expect(form.getSnapshot()).toEqual({ email: 'second@example.com', role: 'member' })
})
