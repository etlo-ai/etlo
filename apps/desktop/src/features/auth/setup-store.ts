import { createStore } from '~/lib/store'

export interface SetupFormState {
  name: string
  email: string
  password: string
  token: string
}

const INITIAL_SETUP_FORM: SetupFormState = {
  name: '',
  email: '',
  password: '',
  token: '',
}

export function canSubmitSetup(form: SetupFormState, served: boolean): boolean {
  return Boolean(form.name.trim() && form.email && form.password && (!served || form.token.trim()))
}

function sameSetupForm(before: SetupFormState, after: SetupFormState): boolean {
  return (
    before.name === after.name &&
    before.email === after.email &&
    before.password === after.password &&
    before.token === after.token
  )
}

export function createSetupForm() {
  return createStore(
    INITIAL_SETUP_FORM,
    (read, publish) => ({
      editName: (name: string) => publish({ ...read(), name }),
      editEmail: (email: string) => publish({ ...read(), email }),
      editPassword: (password: string) => publish({ ...read(), password }),
      editToken: (token: string) => publish({ ...read(), token }),
    }),
    sameSetupForm,
  )
}
