import type { FormEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { FieldError, FieldGroup } from '~/components/ui/field'
import { AuthField, AuthShell } from '~/features/auth/auth-shell'
import { clearJoinError, invitationInUrl, joinErrorHandedOver, useJoined } from '~/features/auth/invitation'
import {
  canSubmitSignIn,
  createSignInForm,
  handedOverJoinErrorReducer,
  noAccessError,
  startHandedOverJoinError,
} from '~/features/auth/sign-in-store'
import { signIn, useSignOut, useVersion } from '~/lib/auth'
import { useEffectStore, useLocalStore, useStore } from '~/lib/effect-store'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { clearUnauthorized } from '~/lib/session'

export function useCookieProblem() {
  const version = useVersion()
  if (!version.data?.secureCookies || window.isSecureContext) return undefined
  return 'This engine only sets secure cookies; open it over https or ask the host to allow insecure cookies (--auth-insecure-cookies).'
}

export function CookieProblem({ children }: { children: string }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  )
}

export function SignInScreen() {
  const queryClient = useQueryClient()
  const formStore = useLocalStore(createSignInForm)
  const form = useStore(formStore)
  const problem = useCookieProblem()
  const submit = useMutation({
    mutationFn: () => signIn(form.email, form.password),
    onSuccess: () => {
      clearUnauthorized()
      // React Query: a refetch keeps a failed query's error while it still holds data from before; a reset clears both.
      void queryClient.resetQueries({ queryKey: queryKeys.me })
    },
  })

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    submit.mutate()
  }

  return (
    <AuthShell
      trust="sign-in"
      title="Sign in"
      description="This workspace is shared by its owner. Sign in with the account you were invited with."
    >
      <form className="flex flex-col gap-6" onSubmit={onSubmit}>
        <FieldGroup>
          {problem && <CookieProblem>{problem}</CookieProblem>}
          <AuthField
            id="email"
            label="Email"
            type="email"
            autoComplete="email"
            autoFocus
            value={form.email}
            onChange={formStore.editEmail}
          />
          <AuthField
            id="password"
            label="Password"
            type="password"
            autoComplete="current-password"
            value={form.password}
            onChange={formStore.editPassword}
          />
          {submit.error && <FieldError>{submit.error.message}</FieldError>}
        </FieldGroup>
        <Button type="submit" pending={submit.isPending} disabled={!canSubmitSignIn(form) || !!problem}>
          Sign in
        </Button>
      </form>
    </AuthShell>
  )
}

export function NoAccessScreen({ message }: { message: string }) {
  const signOut = useSignOut()
  const invitationId = invitationInUrl()
  const joined = useJoined()
  const handedOverStore = useEffectStore(handedOverJoinErrorReducer, startHandedOverJoinError, {
    'claim-join-error': (_state, _effect, dispatch) => {
      const handedOver = joinErrorHandedOver()
      if (handedOver !== undefined) dispatch({ type: 'join-error-claimed', message: handedOver })
      return clearJoinError
    },
  })
  const handedOver = useStore(handedOverStore)
  const join = useMutation({
    mutationFn: (id: string) => client.invitations.accept(id),
    onSuccess: joined,
  })
  const error = noAccessError(join.error?.message, join.isIdle, handedOver)
  return (
    <AuthShell
      trust={invitationId ? 'accept-invitation' : undefined}
      title={invitationId ? 'Join this workspace' : 'No access to this workspace'}
      description={
        invitationId
          ? "This invitation joins the account you're signed in with. If it was sent to another address, sign out and use that one."
          : message
      }
    >
      <div className="flex flex-col gap-3">
        {error && <FieldError>{error}</FieldError>}
        {invitationId && (
          <Button pending={join.isPending} onClick={() => join.mutate(invitationId)}>
            Join
          </Button>
        )}
        <Button variant="outline" pending={signOut.isPending} onClick={() => signOut.mutate()}>
          Sign out
        </Button>
      </div>
    </AuthShell>
  )
}
