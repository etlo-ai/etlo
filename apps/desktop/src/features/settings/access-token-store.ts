import type { SetupToken } from '~/features/settings/mcp-client-setup'
import type { CreatedAccessToken } from '~/lib/engine'
import { createStore } from '~/lib/store'

type TokenReveal = { kind: 'hidden' } | { kind: 'revealed'; accessToken: CreatedAccessToken }

export interface AccessTokenFormState {
  name: string
  reveal: TokenReveal
}

export const canCreateAccessToken = (form: AccessTokenFormState) => form.name.trim() !== ''

export function setupToken(form: AccessTokenFormState): SetupToken {
  return form.reveal.kind === 'revealed'
    ? { kind: 'revealed', token: form.reveal.accessToken.token }
    : { kind: 'placeholder' }
}

const HIDDEN: TokenReveal = { kind: 'hidden' }

export function createAccessTokenForm() {
  let latestSubmit = 0
  return createStore<
    AccessTokenFormState,
    {
      editName: (name: string) => void
      submit: (create: (name: string) => Promise<CreatedAccessToken>) => Promise<void>
      dismiss: () => void
      revoked: (id: string) => void
    }
  >({ name: '', reveal: HIDDEN }, (read, publish) => ({
    editName: (name) => publish({ ...read(), name }),
    submit: async (create) => {
      const name = read().name.trim()
      if (!name) return
      const attempt = ++latestSubmit
      const accessToken = await create(name)
      if (attempt === latestSubmit) publish({ name: '', reveal: { kind: 'revealed', accessToken } })
    },
    dismiss: () => publish({ ...read(), reveal: HIDDEN }),
    revoked: (id) => {
      const { reveal } = read()
      if (reveal.kind === 'revealed' && reveal.accessToken.id === id) publish({ ...read(), reveal: HIDDEN })
    },
  }))
}

export function createAccessTokenRevocation() {
  return createStore(false, (_read, publish) => ({
    open: () => publish(true),
    setOpen: (open: boolean) => publish(open),
    confirm: (revoke: () => Promise<unknown>) => {
      void revoke().then(
        () => publish(false),
        () => {},
      )
    },
  }))
}
