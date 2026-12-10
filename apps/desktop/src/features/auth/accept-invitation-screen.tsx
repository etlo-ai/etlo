import type { FormEvent } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Button } from '~/components/ui/button'
import { FieldError, FieldGroup } from '~/components/ui/field'
import {
  acceptInvitationCopy,
  canSubmitAcceptInvitation,
  createAcceptInvitationForm,
} from '~/features/auth/accept-invitation-store'
import { AuthField, AuthShell } from '~/features/auth/auth-shell'
import {
  handOverJoinError,
  invitationMove,
  useJoined,
  useSignedIn,
  type InvitationAnswer,
  type InvitationMove,
} from '~/features/auth/invitation'
import { CookieProblem, useCookieProblem } from '~/features/auth/sign-in-screen'
import { signIn, signUp } from '~/lib/auth'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'

interface AcceptInvitationScreenProps {
  invitationId: string
}

export function AcceptInvitationScreen({ invitationId }: AcceptInvitationScreenProps) {
  const formStore = useLocalStore(createAcceptInvitationForm)
  const form = useStore(formStore)
  const copy = acceptInvitationCopy(form.mode)
  const problem = useCookieProblem()
  const moves: Record<InvitationMove, () => void> = {
    'forget-invitation-and-sign-in': useJoined(),
    'sign-in-keeping-invitation': useSignedIn(),
  }
  const submit = useMutation({
    mutationFn: async (): Promise<InvitationAnswer> => {
      if (form.mode === 'sign-up') {
        await signUp(invitationId, form.name.trim(), form.email, form.password)
        return 'joined'
      }
      await signIn(form.email, form.password)
      try {
        await client.invitations.accept(invitationId)
        return 'joined'
      } catch (error) {
        handOverJoinError((error as Error).message)
        return 'signed-in'
      }
    },
    onSuccess: (answer) => moves[invitationMove(answer)](),
  })

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    submit.mutate()
  }

  return (
    <AuthShell
      trust="accept-invitation"
      title="Join this workspace"
      description={copy.description}
      footer={
        <>
          {copy.switchPrompt}
          <Button variant="link" size="inline" onClick={formStore.toggleMode}>
            {copy.switchAction}
          </Button>
        </>
      }
    >
      <form className="flex flex-col gap-6" onSubmit={onSubmit}>
        <FieldGroup>
          {problem && <CookieProblem>{problem}</CookieProblem>}
          {form.mode === 'sign-up' && (
            <AuthField
              id="name"
              label="Name"
              autoComplete="name"
              autoFocus
              value={form.name}
              onChange={formStore.editName}
            />
          )}
          <AuthField
            id="email"
            label="Email"
            type="email"
            autoComplete="email"
            value={form.email}
            onChange={formStore.editEmail}
          />
          <AuthField
            id="password"
            label="Password"
            type="password"
            autoComplete={copy.passwordAutoComplete}
            value={form.password}
            onChange={formStore.editPassword}
          />
          {submit.error && <FieldError>{submit.error.message}</FieldError>}
        </FieldGroup>
        <Button
          type="submit"
          pending={submit.isPending}
          disabled={!canSubmitAcceptInvitation(form) || !!problem}
        >
          {copy.submitLabel}
        </Button>
      </form>
    </AuthShell>
  )
}
