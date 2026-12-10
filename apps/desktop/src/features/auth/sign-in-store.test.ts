import { expect, test } from 'bun:test'
import {
  canSubmitSignIn,
  createSignInForm,
  handedOverJoinErrorReducer,
  noAccessError,
  startHandedOverJoinError,
} from '~/features/auth/sign-in-store'
import { createEffectStore } from '~/lib/effect-store'

test('sign-in form starts empty and requires both email and password', () => {
  const form = createSignInForm()

  expect(form.getSnapshot()).toEqual({ email: '', password: '' })
  expect(canSubmitSignIn(form.getSnapshot())).toBe(false)

  form.editEmail('ada@example.com')
  expect(canSubmitSignIn(form.getSnapshot())).toBe(false)

  form.editPassword('secret')
  expect(canSubmitSignIn(form.getSnapshot())).toBe(true)
  expect(form.getSnapshot()).toEqual({ email: 'ada@example.com', password: 'secret' })
})

test('editing a sign-in field with the same value does not notify subscribers', () => {
  const form = createSignInForm()
  let notifications = 0
  const unsubscribe = form.subscribe(() => {
    notifications += 1
  })

  form.editPassword('secret')
  form.editPassword('secret')
  unsubscribe()

  expect(notifications).toBe(1)
})

test('handed-over join error claims on mount, clears on unmount, and keeps the claimed message across remount', () => {
  let pending: string | undefined = 'Invitation belongs to another email'
  const store = createEffectStore(handedOverJoinErrorReducer, startHandedOverJoinError)
  const handlers = {
    'claim-join-error': (
      _state: string | undefined,
      _effect: { type: 'claim-join-error' },
      dispatch: (event: { type: 'join-error-claimed'; message: string }) => void,
    ) => {
      if (pending !== undefined) dispatch({ type: 'join-error-claimed', message: pending })
      return () => {
        pending = undefined
      }
    },
  }

  expect(store.getSnapshot()).toBeUndefined()

  const unmountFirst = store.mount(() => handlers)
  expect(store.getSnapshot()).toBe('Invitation belongs to another email')
  expect(pending).toBe('Invitation belongs to another email')

  unmountFirst()
  expect(pending).toBeUndefined()
  expect(store.getSnapshot()).toBe('Invitation belongs to another email')

  const unmountSecond = store.mount(() => handlers)
  expect(store.getSnapshot()).toBe('Invitation belongs to another email')
  unmountSecond()

  const fresh = createEffectStore(handedOverJoinErrorReducer, startHandedOverJoinError)
  const unmountFresh = fresh.mount(() => handlers)
  expect(fresh.getSnapshot()).toBeUndefined()
  unmountFresh()
})

test('noAccessError prefers the latest join error and hides handed-over error once join is no longer idle', () => {
  expect(noAccessError(undefined, true, 'Wrong email')).toBe('Wrong email')
  expect(noAccessError(undefined, false, 'Wrong email')).toBeUndefined()
  expect(noAccessError('Expired invitation', false, 'Wrong email')).toBe('Expired invitation')
  expect(noAccessError('Expired invitation', true, 'Wrong email')).toBe('Expired invitation')
  expect(noAccessError(undefined, true, undefined)).toBeUndefined()
})
