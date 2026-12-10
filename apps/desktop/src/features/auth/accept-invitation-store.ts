import { createStore } from '~/lib/store'

export type AcceptInvitationMode = 'sign-up' | 'sign-in'

export interface AcceptInvitationFormState {
  mode: AcceptInvitationMode
  name: string
  email: string
  password: string
}

export interface AcceptInvitationCopy {
  description: string
  switchPrompt: string
  switchAction: string
  passwordAutoComplete: 'new-password' | 'current-password'
  submitLabel: string
}

const ACCEPT_INVITATION_COPY: Record<AcceptInvitationMode, AcceptInvitationCopy> = {
  'sign-up': {
    description: 'You were invited. Create an account with the email address the invitation went to.',
    switchPrompt: 'Already have an account?',
    switchAction: 'Sign in instead',
    passwordAutoComplete: 'new-password',
    submitLabel: 'Create account and join',
  },
  'sign-in': {
    description: 'Sign in with your account to join.',
    switchPrompt: 'New here?',
    switchAction: 'Create an account',
    passwordAutoComplete: 'current-password',
    submitLabel: 'Sign in and join',
  },
}

const INITIAL_ACCEPT_INVITATION_FORM: AcceptInvitationFormState = {
  mode: 'sign-up',
  name: '',
  email: '',
  password: '',
}

export function acceptInvitationCopy(mode: AcceptInvitationMode): AcceptInvitationCopy {
  return ACCEPT_INVITATION_COPY[mode]
}

export function canSubmitAcceptInvitation(form: AcceptInvitationFormState): boolean {
  return Boolean(form.email && form.password && (form.mode === 'sign-in' || form.name.trim()))
}

function sameAcceptInvitationForm(
  before: AcceptInvitationFormState,
  after: AcceptInvitationFormState,
): boolean {
  return (
    before.mode === after.mode &&
    before.name === after.name &&
    before.email === after.email &&
    before.password === after.password
  )
}

export function createAcceptInvitationForm() {
  return createStore(
    INITIAL_ACCEPT_INVITATION_FORM,
    (read, publish) => ({
      editName: (name: string) => publish({ ...read(), name }),
      editEmail: (email: string) => publish({ ...read(), email }),
      editPassword: (password: string) => publish({ ...read(), password }),
      toggleMode: () => {
        const current = read()
        publish({ ...current, mode: current.mode === 'sign-up' ? 'sign-in' : 'sign-up' })
      },
    }),
    sameAcceptInvitationForm,
  )
}
