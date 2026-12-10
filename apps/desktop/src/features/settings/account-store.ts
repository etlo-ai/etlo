import { createStore } from '~/lib/store'

type ProfileNameDraft = { kind: 'idle' } | { kind: 'editing'; value: string }

export function createProfileNameField() {
  return createStore({ kind: 'idle' } as ProfileNameDraft, (_read, publish) => ({
    edit: (value: string) => publish({ kind: 'editing', value }),
    reset: () => publish({ kind: 'idle' }),
  }))
}

export interface PasswordFormState {
  currentPassword: string
  newPassword: string
  confirmPassword: string
  revokeOtherSessions: boolean
}

const EMPTY_PASSWORD_FORM: PasswordFormState = {
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
  revokeOtherSessions: true,
}

export const MIN_PASSWORD_LENGTH = 8

export function passwordFormProblem(form: PasswordFormState): string | null {
  if (form.currentPassword.length === 0) return 'Enter your current password.'
  if (form.newPassword.length < MIN_PASSWORD_LENGTH) {
    return `New password must be at least ${MIN_PASSWORD_LENGTH} characters.`
  }
  if (form.newPassword !== form.confirmPassword) return 'New passwords do not match.'
  return null
}

export function canSubmitPasswordForm(form: PasswordFormState): boolean {
  return passwordFormProblem(form) === null
}

export function createPasswordForm() {
  return createStore(EMPTY_PASSWORD_FORM, (read, publish) => ({
    setCurrentPassword: (currentPassword: string) => publish({ ...read(), currentPassword }),
    setNewPassword: (newPassword: string) => publish({ ...read(), newPassword }),
    setConfirmPassword: (confirmPassword: string) => publish({ ...read(), confirmPassword }),
    setRevokeOtherSessions: (revokeOtherSessions: boolean) => publish({ ...read(), revokeOtherSessions }),
    reset: () => publish(EMPTY_PASSWORD_FORM),
  }))
}
