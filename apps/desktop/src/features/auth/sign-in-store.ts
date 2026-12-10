import type { Exec } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

export interface SignInFormState {
  email: string
  password: string
}

const INITIAL_SIGN_IN_FORM: SignInFormState = {
  email: '',
  password: '',
}

export function canSubmitSignIn(form: SignInFormState): boolean {
  return Boolean(form.email && form.password)
}

function sameSignInForm(before: SignInFormState, after: SignInFormState): boolean {
  return before.email === after.email && before.password === after.password
}

export function createSignInForm() {
  return createStore(
    INITIAL_SIGN_IN_FORM,
    (read, publish) => ({
      editEmail: (email: string) => publish({ ...read(), email }),
      editPassword: (password: string) => publish({ ...read(), password }),
    }),
    sameSignInForm,
  )
}

export type HandedOverJoinErrorEvent = { type: 'join-error-claimed'; message: string }

export type HandedOverJoinErrorEffect = { type: 'claim-join-error' }

export function startHandedOverJoinError(exec: Exec<HandedOverJoinErrorEffect>): string | undefined {
  exec({ type: 'claim-join-error' })
  return undefined
}

export function handedOverJoinErrorReducer(
  _state: string | undefined,
  event: HandedOverJoinErrorEvent,
): string | undefined {
  switch (event.type) {
    case 'join-error-claimed':
      return event.message
  }
}

export function noAccessError(
  joinError: string | undefined,
  joinIdle: boolean,
  handedOver: string | undefined,
): string | undefined {
  return joinError ?? (joinIdle ? handedOver : undefined)
}
