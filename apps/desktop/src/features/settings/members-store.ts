import type { Role } from '~/lib/auth'
import { createStore } from '~/lib/store'

export interface InviteFormState {
  email: string
  role: Role
}

export const canSendInvite = (form: InviteFormState) => form.email.trim() !== ''

export function createMemberRemoval() {
  return createStore(false, (_read, publish) => ({
    open: () => publish(true),
    setOpen: (open: boolean) => publish(open),
    confirm: (remove: () => Promise<unknown>) => {
      void remove().then(
        () => publish(false),
        () => {},
      )
    },
  }))
}

export function createInviteForm() {
  let latestSubmit = 0
  return createStore<
    InviteFormState,
    {
      editEmail: (email: string) => void
      chooseRole: (role: Role) => void
      submit: (send: (invite: InviteFormState) => Promise<unknown>) => void
    }
  >(
    { email: '', role: 'member' },
    (read, publish) => ({
      editEmail: (email) => publish({ ...read(), email }),
      chooseRole: (role) => publish({ ...read(), role }),
      submit: (send) => {
        const current = read()
        const email = current.email.trim()
        if (!email) return
        const attempt = ++latestSubmit
        void send({ email, role: current.role }).then(
          () => {
            if (attempt === latestSubmit) publish({ ...read(), email: '' })
          },
          () => {},
        )
      },
    }),
    (before, after) => before.email === after.email && before.role === after.role,
  )
}
